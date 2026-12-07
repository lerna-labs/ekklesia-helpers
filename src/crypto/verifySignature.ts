/**
 * Signature verification for Cardano addresses.
 *
 * Supports Ed25519 signatures (basic, CIP-8, CIP-30) and COSE Sign1 structures.
 * Handles pool registration and calidus key lookups and native script
 * (multisig) validation.
 *
 * @module crypto/verifySignature
 */

import { bech32 } from 'bech32';
import cbor from 'cbor';
import pkg from 'blakejs';
const { blake2bHex } = pkg;

import { PublicKey, Ed25519Signature } from '@emurgo/cardano-serialization-lib-nodejs';
import { getAddressType } from '../validation/address.js';
import { getScript, fetchCalidusKey, validatePool } from '../cardano/cardanoApi.js';
import {
  prepareNativeScript,
  readNativeScriptOptions,
  nativeScriptKeyHashes,
  type NativeScript,
  type NativeScriptOptions,
} from './nativeScript.js';

/** A signature object as submitted by wallets. */
export interface SignatureObject {
  signature?: string;
  publicKey?: string;
  key?: string;
  COSE_Sign1_hex?: string;
  COSE_Key_hex?: string;
}

/** Error result from signature verification. */
export interface SignatureError {
  error: string;
}

/** Script criteria extracted from a native script. */
export interface ScriptCriteria {
  keys: string[];
  signers: string[];
  signed: number;
  required: number;
  count: number;
}

const regExpHex = /^[0-9a-fA-F]+$/;

/** CIP-151, Calidus Key (payload field 7): an all-zero key revokes the pool's Calidus key. */
const regExpRevokedCalidusKey = /^0+$/;

function getHash(content: string, digestLengthBytes = 32): string {
  return blake2bHex(Buffer.from(content, 'hex'), undefined, digestLengthBytes);
}

function validate_cose_key(cose_key_structure: Map<number, unknown>): SignatureError | false {
  if (!(cose_key_structure instanceof Map) || cose_key_structure.size < 4) {
    return { error: 'COSE Key is invalid' };
  }
  if (cose_key_structure.get(1) !== 1) {
    return { error: "COSE Key map label '1' (kty) is not '1' (OKP)" };
  }
  if (cose_key_structure.get(3) !== -8) {
    return { error: "COSE Key map label '3' (alg) is not '-8' (EdDSA)" };
  }
  if (cose_key_structure.get(-1) !== 6) {
    return { error: "COSE Key map label '-1' (crv) is not '6' (Ed25519)" };
  }
  if (!cose_key_structure.has(-2)) {
    return { error: "COSE Key map label '-2' (public key) is missing" };
  }
  const pub_key_buffer = cose_key_structure.get(-2);
  if (!Buffer.isBuffer(pub_key_buffer)) {
    return { error: 'PublicKey entry of COSE Key is not a bytearray' };
  }
  return false;
}

function validate_cose_sign1(cose_sign1_structure: unknown[]): SignatureError | false {
  if (!Array.isArray(cose_sign1_structure) || cose_sign1_structure.length !== 4) {
    return { error: 'COSE Signature is invalid' };
  }
  const protectedHeader_buffer = cose_sign1_structure[0] as Buffer;
  if (!Buffer.isBuffer(protectedHeader_buffer)) {
    return { error: 'COSE Signature protected Header is invalid' };
  }
  const protectedHeader = cbor.decode(protectedHeader_buffer) as Map<string | number, unknown>;
  if (!protectedHeader.has(1)) {
    return { error: "Protected Header map label '1' is missing" };
  }
  if (protectedHeader.get(1) !== -8) {
    return { error: "Protected Header map label '1' (alg) is not '-8' (EdDSA)" };
  }
  if (!protectedHeader.has('address')) {
    return { error: "Protected Header does not have 'address' label" };
  }
  const sign_addr_buffer = protectedHeader.get('address');
  if (!Buffer.isBuffer(sign_addr_buffer)) {
    return { error: 'Protected Header signer address is not a bytearray' };
  }
  return false;
}

function make_cose1_sig_structure(payload: string, cose_sign1_structure: unknown[]): string {
  const protectedHeader_cbor_hex = (cose_sign1_structure[0] as Buffer).toString('hex');
  const sig_structure = [
    'Signature1',
    Buffer.from(protectedHeader_cbor_hex, 'hex'),
    Buffer.from(''),
    Buffer.from(payload, 'hex'),
  ];
  const encoded = cbor.encode(sig_structure) as Buffer;
  return encoded.toString('hex');
}

function standardize_signature(signature: SignatureObject): SignatureObject {
  if (typeof signature !== 'object') {
    throw new Error('Signature is not a valid JSON object');
  }

  try {
    if (signature.key) cbor.decode(signature.key);
    if (signature.signature) cbor.decode(signature.signature);
    if (signature.signature) signature.COSE_Sign1_hex = signature.signature;
    if (signature.key) signature.COSE_Key_hex = signature.key;
  } catch (_e) {
    // Not CBOR — probably a regular Ed25519 witness
  }

  if (signature.signature) {
    if (!regExpHex.test(signature.signature)) {
      try {
        signature.signature = Buffer.from(
          bech32.fromWords(bech32.decode(signature.signature, 128).words),
        ).toString('hex');
      } catch (error) {
        throw new Error('Signature is invalid', { cause: error });
      }
    }
  }

  return signature;
}

function get_cose_public_key(signature: SignatureObject): string {
  if (!signature.COSE_Sign1_hex || !regExpHex.test(signature.COSE_Sign1_hex)) {
    throw new Error('COSE Signature is invalid');
  }
  if (!signature.COSE_Key_hex || !regExpHex.test(signature.COSE_Key_hex)) {
    throw new Error('COSE Key is invalid');
  }
  const cose_key_structure = cbor.decode(Buffer.from(signature.COSE_Key_hex, 'hex')) as Map<
    number,
    unknown
  >;
  const error = validate_cose_key(cose_key_structure);
  if (error) throw new Error(error.error);

  const pub_key_buffer = cose_key_structure.get(-2) as Buffer;
  return pub_key_buffer.toString('hex');
}

function get_cose_header(data: unknown[]): Map<string, unknown> {
  let unprotectedHeader = data[1] as Map<string, unknown> | Record<string, unknown>;
  if (!(unprotectedHeader instanceof Map) && typeof unprotectedHeader === 'object') {
    unprotectedHeader = new Map(Object.entries(unprotectedHeader));
  }
  if (!(unprotectedHeader instanceof Map)) {
    throw new Error('Unprotected header is not a map');
  }
  return unprotectedHeader;
}

function parse_cose_signature(
  signature: SignatureObject,
  payload: string,
): { payload_hex: string; signature_hex: string; signed_address_hex: string } {
  const cose_sign1_structure = cbor.decode(
    Buffer.from(signature.COSE_Sign1_hex!, 'hex'),
  ) as unknown[];

  const error = validate_cose_sign1(cose_sign1_structure);
  if (error) throw new Error(error.error);

  const protectedHeader = cbor.decode(cose_sign1_structure[0] as Buffer) as Map<string, Buffer>;
  const signed_address_hex = protectedHeader.get('address')!.toString('hex');

  const unprotectedHeader = get_cose_header(cose_sign1_structure);
  const isHashed = unprotectedHeader.get('hashed');
  if (isHashed) {
    payload = getHash(payload, 28);
  }

  const payload_hex = make_cose1_sig_structure(payload, cose_sign1_structure);
  const signature_hex = (cose_sign1_structure[3] as Buffer).toString('hex');

  return { payload_hex, signature_hex, signed_address_hex };
}

interface KeySigPayload {
  verification_key: InstanceType<typeof PublicKey>;
  ed_sig: InstanceType<typeof Ed25519Signature>;
  signed_payload_hex: string;
  signed_address_hex?: string;
}

function get_key_signature_and_payload(signature: SignatureObject, payload: string): KeySigPayload {
  let public_key_hex: string, ed_signature_hex: string, signed_payload_hex: string;
  let signed_address_hex: string | undefined;

  if (signature.COSE_Sign1_hex) {
    public_key_hex = get_cose_public_key(signature);
    const parsed = parse_cose_signature(signature, payload);
    signed_payload_hex = parsed.payload_hex;
    ed_signature_hex = parsed.signature_hex;
    signed_address_hex = parsed.signed_address_hex;
  } else {
    if (regExpHex.test(payload)) {
      signed_payload_hex = payload;
    } else {
      signed_payload_hex = Buffer.from(payload).toString('hex');
    }
    ed_signature_hex = signature.signature!;
    public_key_hex = (signature.publicKey || signature.key)!;
  }

  let verification_key: InstanceType<typeof PublicKey>;
  try {
    verification_key = PublicKey.from_hex(public_key_hex);
  } catch (error) {
    throw new Error('Invalid signature key', { cause: error });
  }

  let ed_sig: InstanceType<typeof Ed25519Signature>;
  try {
    ed_sig = Ed25519Signature.from_hex(ed_signature_hex);
  } catch (error) {
    throw new Error('Invalid signature', { cause: error });
  }

  return { verification_key, ed_sig, signed_payload_hex, signed_address_hex };
}

/**
 * Verifies an Ed25519 or COSE signature against a Cardano address.
 *
 * For a pool ID, the pool must be registered (see {@link validatePool}), and
 * the signature may come from the pool cold key, whose hash is the pool ID, or
 * from the pool's active calidus key. A revoked calidus key matches nothing.
 *
 * The protected `address` header of a COSE signature must name the claimed
 * address. For a DRep it may instead name the DRep key hash, its CIP-129 ID or
 * a type 6 address carrying the key hash, and for a pool signed with its
 * calidus key it may name the calidus ID.
 *
 * @param payload - The hex-encoded payload that was signed.
 * @param address - The bech32-encoded Cardano address of the signer.
 * @param signature - The signature object (Ed25519 or COSE format).
 * @returns `true` if the signature is valid, `false` if invalid, or a
 *   {@link SignatureError}, which is `{ error: 'Pool is not registered' }` for a
 *   pool that is retired or was never registered.
 * @throws {@link ProviderError} if chain data is needed and the provider is
 *   unreachable. Pool IDs trigger a registration lookup, and a calidus key
 *   lookup unless the cold key signed, so a returned {@link SignatureError}
 *   always means the provider answered, never that a lookup failed.
 *
 * @example
 * ```ts
 * const result = await verifySignature(payloadHex, "stake1u...", {
 *   signature: "3e1c...",
 *   publicKey: "4aaf...",
 * });
 * if (result === true) console.log("Valid!");
 * ```
 */
export async function verifySignature(
  payload: string,
  address: string,
  signature: SignatureObject,
): Promise<boolean | SignatureError> {
  if (!payload) return { error: 'Payload is missing' };
  if (!address) return { error: 'Signer address is not provided' };
  if (signature === null) {
    return { error: 'Signature is not a valid JSON object' };
  }
  if (typeof signature !== 'object') {
    return { error: 'Signature is not a valid JSON object' };
  }

  let verification_key: InstanceType<typeof PublicKey>,
    signed_payload_hex: string,
    ed_sig: InstanceType<typeof Ed25519Signature>,
    signed_address_hex: string | undefined;

  try {
    signature = standardize_signature(signature);
    ({ verification_key, ed_sig, signed_payload_hex, signed_address_hex } =
      get_key_signature_and_payload(signature, payload));
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  const type_details = getAddressType(address);
  if ('error' in type_details) return type_details;

  let keyHash = type_details.keyHash;
  const SignatureKeyHash = verification_key.hash();
  const header_addresses = [
    Buffer.from(bech32.fromWords(bech32.decode(address, 256).words)).toString('hex'),
  ];

  switch (type_details.type) {
    case 'pool': {
      if (!(await validatePool(address))) return { error: 'Pool is not registered' };
      // CIP-151, Scope (payload field 1): the pool ID is the hash of the pool cold key.
      if (keyHash === SignatureKeyHash.to_hex()) break;
      const calidus_key = await fetchCalidusKey(address);
      if (calidus_key != null && !regExpRevokedCalidusKey.test(calidus_key.calidus_pub_key)) {
        keyHash = PublicKey.from_hex(calidus_key.calidus_pub_key).hash().to_hex();
        header_addresses.push('a1' + keyHash);
      }
      break;
    }
    case 'drep':
      // Bare key hash, CIP-129 ID, or CIP-95 type 6 address on testnet or mainnet.
      header_addresses.push(keyHash, '22' + keyHash, '60' + keyHash, '61' + keyHash);
      break;
    default:
      break;
  }

  if (keyHash !== SignatureKeyHash.to_hex()) {
    return { error: 'The key used for signing does not match the address provided!' };
  }

  if (signed_address_hex !== undefined && !header_addresses.includes(signed_address_hex)) {
    return { error: 'The signed address does not match the address provided!' };
  }

  return verification_key.verify(Buffer.from(signed_payload_hex, 'hex'), ed_sig);
}

/**
 * Checks if a signature is valid for a script-based address.
 *
 * Verifies that the signing key is one of the keys in the native script
 * and that the signature itself is cryptographically valid. It checks
 * membership only, so it takes no time-lock mode.
 *
 * @param payload - The hex-encoded payload that was signed.
 * @param address - The bech32-encoded script address.
 * @param signature - The signature object.
 * @param script_body - Optional pre-fetched script body. If not provided, fetched from Koios.
 * @returns `true` if valid, or a {@link SignatureError}.
 * @throws {@link ProviderError} if `script_body` is omitted and the provider is
 *   unreachable. An `error` of `'Script not found'` therefore means the script
 *   is genuinely unpublished, not that the lookup failed. Pass a pre-fetched
 *   `script_body` to avoid the lookup entirely.
 */
export async function isPartyToScript(
  payload: string,
  address: string,
  signature: SignatureObject,
  script_body?: Record<string, unknown>,
): Promise<boolean | SignatureError> {
  if (!payload) return { error: 'Payload is missing' };
  if (!address) return { error: 'Signer address is not provided' };
  if (typeof signature !== 'object') {
    return { error: 'Signature is not a valid JSON object' };
  }

  const address_type = getAddressType(address);
  if ('error' in address_type) return address_type;
  if (address_type.hashType !== 'script') {
    return { error: 'Address is not script-based' };
  }

  if (!script_body) {
    const fetched = await getScript(address_type.keyHash.trim());
    if (!fetched) return { error: 'Script not found' };
    script_body = fetched;
  }

  if (script_body.type !== 'timelock') {
    return { error: 'Only native scripts are supported' };
  }

  let scriptKeyHashes: string[];
  try {
    scriptKeyHashes = nativeScriptKeyHashes(script_body.value as NativeScript);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  let verification_key: InstanceType<typeof PublicKey>,
    ed_sig: InstanceType<typeof Ed25519Signature>,
    signed_payload_hex: string;
  try {
    signature = standardize_signature(signature);
    ({ verification_key, ed_sig, signed_payload_hex } = get_key_signature_and_payload(
      signature,
      payload,
    ));
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  const SignatureKeyHash = verification_key.hash();
  if (scriptKeyHashes.includes(SignatureKeyHash.to_hex())) {
    return verification_key.verify(Buffer.from(signed_payload_hex, 'hex'), ed_sig);
  } else {
    return { error: 'The signature is not part of the script' };
  }
}

/** Internal type for native script contents. */
interface ScriptContents {
  type: string;
  scripts: ScriptContents[];
  keyHash?: string;
  required?: number;
}

/**
 * Extracts signing requirements from a Cardano native script.
 *
 * Recursively processes `all`, `any`, and `atLeast` script types to determine
 * which keys can sign and how many signatures are required.
 *
 * @deprecated This flattens a nested script into one key list with one
 *   threshold, so `required` is only meaningful for a single-level script. For
 *   `all [any [k1, k2], any [k3, k4]]` it demands four signatures, and for
 *   `any [all [k1, k2], k3]` it accepts k1 alone. It also drops `before` and
 *   `after` clauses and throws on a script whose root is a bare `sig`. Use
 *   {@link evaluateNativeScript} instead.
 * @param script_contents - The native script value object.
 * @param carry - Accumulator for recursive processing (internal use).
 * @returns The extracted {@link ScriptCriteria}.
 */
export function getScriptCriteria(
  script_contents: ScriptContents,
  carry: ScriptCriteria = { keys: [], signers: [], signed: 0, required: 1, count: 0 },
): ScriptCriteria {
  script_contents.scripts.forEach((script) => {
    switch (script.type) {
      case 'sig':
        carry.keys.push(script.keyHash!);
        carry.count++;
        break;
      case 'after':
      case 'before':
        break;
      default:
        carry = getScriptCriteria(script, carry);
        break;
    }
  });

  switch (script_contents.type) {
    case 'all':
      carry.required = carry.count;
      break;
    case 'any':
      carry.required = 1;
      break;
    case 'atLeast':
      carry.required = script_contents.required!;
      break;
    default:
      console.error('Unexpected script contents type!', script_contents.type);
      break;
  }

  return carry;
}

/**
 * Copies a signature's fields into a plain object, reading each once with ordinary property
 * access, so getters such as a Mongoose subdocument's are read as usual. The caller's object is
 * never changed, and every later step reads the copy, so the key that is verified is the key that
 * is counted.
 */
function snapshotSignature(sig: SignatureObject): SignatureObject {
  if (typeof sig !== 'object' || sig === null) return sig;
  const source = sig as unknown as Record<string, unknown>;
  const copy: Record<string, unknown> = {};
  for (const key of ['signature', 'publicKey', 'key', 'COSE_Sign1_hex', 'COSE_Key_hex']) {
    const value = source[key];
    if (value !== undefined) copy[key] = value;
  }
  return copy as SignatureObject;
}

/**
 * Validates multiple signatures against a native script's requirements.
 *
 * Collects the key hashes of the signatures that verify and belong to the
 * script, without duplicates, and evaluates the script against them with
 * {@link evaluateNativeScript}, so nested `all`, `any` and `atLeast` clauses
 * are honoured. `options` is required and names the time-lock rule. Mode
 * `cip88` counts every `before` and `after` as satisfied, as the Cardano Token
 * Registry's `evaluatePolicy` does, and applies that rule to CIP-88 and CIP-151
 * registrations, which define no time-lock rule of their own. Mode `strict`
 * evaluates them against a slot, or a validity interval, as the ledger would. A script that is satisfied
 * with no signature has no owner, so it returns a {@link SignatureError}.
 *
 * Missing, null or invalid `options` throw a {@link NativeScriptError}, and the
 * promise rejects. The check runs before any provider lookup or signature work,
 * so a caller written against the old four-argument form fails closed. It does
 * not return a {@link SignatureError}, which is truthy and could be read as a
 * result. The options and the script are each read once, and the no-owner guard
 * and the verdict use the same parsed script and the same options. Each signature's
 * fields are read once into a copy, which is verified once and counted by the key
 * hash that was verified; the caller's objects are not changed. Script input
 * must be finite: a cycle means the same object reached again, and an accessor or
 * Proxy that returns a fresh object on every read can build an endless tree that
 * this check cannot see.
 *
 * @param payload - The hex-encoded payload that was signed.
 * @param address - The bech32-encoded script address.
 * @param signatures - Array of signature objects from different signers.
 * @param script_body - Pre-fetched script body, or `undefined` to fetch it from the provider.
 * @param options - The time-lock rule: `{ mode: 'cip88' }`, `{ mode: 'strict', slot }` or `{ mode: 'strict', interval }`.
 * @returns `true` if the valid signatures satisfy the script, `false` otherwise,
 *   or a {@link SignatureError}, which includes a malformed script and one that
 *   needs no signature.
 * @throws {@link NativeScriptError} if `options` is missing or invalid, including
 *   a `strict` mode without exactly one of `slot` and `interval`.
 * @throws {@link ProviderError} if `script_body` is omitted and the provider is
 *   unreachable. Callers gating on completeness must treat a throw as "unknown"
 *   rather than falling through to the complete branch: a {@link SignatureError}
 *   is truthy, so `if (!result)` does not catch it.
 *
 * @example
 * ```ts
 * const result = await validateScriptSignatures(payloadHex, 'drep_script1...', signatures, undefined, {
 *   mode: 'cip88',
 * });
 * if (result === true) console.log('Script satisfied');
 * ```
 */
export async function validateScriptSignatures(
  payload: string,
  address: string,
  signatures: SignatureObject[],
  script_body: Record<string, unknown> | undefined,
  options: NativeScriptOptions,
): Promise<boolean | SignatureError> {
  // Options come first and are read once. A missing or invalid mode throws NativeScriptError, so
  // it cannot be mistaken for a verdict, and the guard and the verdict below use this one value.
  const rule = readNativeScriptOptions(options);
  if (!payload) return { error: 'Payload is missing' };
  if (!address) return { error: 'Signer address is not provided' };
  if (!Array.isArray(signatures)) return { error: 'Signatures must be an array' };

  const address_type = getAddressType(address);
  if ('error' in address_type) return address_type;

  if (!script_body) {
    const fetched = await getScript(address_type.keyHash);
    if (!fetched) return { error: 'Script not found' };
    script_body = fetched;
  }

  if (script_body.type !== 'timelock') {
    return { error: 'Only native scripts are supported' };
  }

  let prepared: ReturnType<typeof prepareNativeScript>;
  try {
    prepared = prepareNativeScript(script_body.value, rule);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  if (!prepared.requiresSignature) {
    return { error: 'Script can be satisfied without any signature' };
  }

  // Each signature is copied once, verified once, and counted by the key hash that was verified.
  // Membership uses the key hashes of the script already parsed above, not a second read of it.
  const scriptKeys = new Set(prepared.keyHashes);
  const signers = new Set<string>();
  for (const original of signatures) {
    let sig: SignatureObject;
    try {
      sig = standardize_signature(snapshotSignature(original));
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
    if (address_type.hashType !== 'script') continue;
    try {
      const { verification_key, ed_sig, signed_payload_hex } = get_key_signature_and_payload(
        sig,
        payload,
      );
      const keyHash = verification_key.hash().to_hex();
      if (
        scriptKeys.has(keyHash) &&
        verification_key.verify(Buffer.from(signed_payload_hex, 'hex'), ed_sig)
      ) {
        signers.add(keyHash);
      }
    } catch {
      // A malformed signature does not count, as in isPartyToScript.
    }
  }

  try {
    return prepared.evaluate(signers);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
