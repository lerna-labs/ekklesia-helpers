/**
 * Types, limits and shared rules for the deposit transaction: a treasury
 * donation, a payment to a configured address, or both, paid from a
 * proposer's own key addresses and co-signed by a key the caller holds.
 *
 * Every exported function takes and returns plain values (hex strings,
 * bigints, plain objects), so a caller that loads a different
 * cardano-serialization-lib can use them.
 *
 * @module cardano/depositTx
 */

import { bech32 } from 'bech32';

import type { ChainAsset, ChainUtxo, ProtocolParams } from './provider.js';
import { parseUtxoRef } from './provider.js';
import { blake2b256Hex, hexToBytes, isHexOfLength } from './txBytes.js';

/** Most inputs a deposit transaction may spend. */
export const DEPOSIT_MAX_INPUTS = 20;

/** Slots from the tip to the end of a deposit transaction's validity. */
export const DEPOSIT_VALIDITY_SLOTS = 1_800;

/** Metadata label of a transaction message (CIP-20). */
export const DEPOSIT_MESSAGE_LABEL = 674;

/** Longest line of a transaction message, in UTF-8 bytes (CIP-20). */
export const DEPOSIT_MESSAGE_LINE_MAX_BYTES = 64;

/** The parameters a deposit transaction is priced and sized by. */
export type DepositProtocolParams = Pick<
  ProtocolParams,
  'minFeeA' | 'minFeeB' | 'coinsPerUtxoByte' | 'maxTxSize' | 'maxValueSize'
>;

/** A payment of exact lovelace to an address. */
export interface DepositPayment {
  /** Bech32 Shelley address on the requirement's network. */
  address: string;
  /** Lovelace, at least 1. */
  amount: bigint;
}

/**
 * The CIP-20 message every deposit transaction carries. Its last line is always
 * the message identifier, so every co-signed transaction counts for one vote.
 */
export interface DepositMessage {
  /** Text lines written before the code, each at most 64 bytes of UTF-8. May be empty. */
  lines: string[];
  /** The message identifier from {@link depositCode}: 64 lowercase hex characters. */
  code: string;
}

/** What a deposit transaction must do, independent of which outputs pay for it. */
export interface DepositRequirement {
  /** 0 for a test network, 1 for mainnet. */
  networkId: 0 | 1;
  /** The proposer's stake key hash, 28 bytes as hex. */
  stakeKeyHash: string;
  /** The co-signer's key hash, 28 bytes as hex. */
  cosignerKeyHash: string;
  /** Exact treasury donation in lovelace; `0n` writes no donation. */
  treasuryDonation: bigint;
  /** An exact payment to an address, or `null` for none. */
  payment: DepositPayment | null;
  /** The message; its code is always the last line. */
  message: DepositMessage;
}

/** Inputs to {@link buildDepositTx}. */
export interface BuildDepositTxParams {
  requirement: DepositRequirement;
  /** Candidate outputs, already resolved on chain (see `fetchUtxosByRef`). */
  candidates: readonly ChainUtxo[];
  /**
   * A `txhash#index` that must be spent, for example an input of an earlier
   * transaction for the same deposit that is still within its validity, so
   * that the two can never both land. `null` or absent for none.
   */
  requiredInput?: string | null;
  /**
   * Slot of the provider's tip. Validity ends {@link DEPOSIT_VALIDITY_SLOTS}
   * later, or at `invalidHereafter` if that is sooner.
   */
  tipSlot: number;
  /**
   * First slot of the vote's window. When given, the body's validity interval
   * starts here (body key 8). `null` or absent for none.
   */
  invalidBefore?: number | null;
  /**
   * Upper slot of the vote's window. When given, validity ends here at the
   * latest, and the ledger accepts the transaction only in a slot below it.
   * `null` or absent for none.
   */
  invalidHereafter?: number | null;
  protocolParams: DepositProtocolParams;
}

/** A built deposit transaction, as plain values to store and check later. */
export interface DepositTxRecord {
  /** blake2b-256 of {@link bodyHex}. */
  txId: string;
  /** The unsigned transaction: body, an empty witness set, and the auxiliary data. */
  txHex: string;
  /** Body bytes. The final transaction carries exactly these bytes. */
  bodyHex: string;
  /** Auxiliary data bytes: the message. */
  auxiliaryDataHex: string;
  /** Spent outputs in selection order. Change goes to the address of the first. */
  inputs: ChainUtxo[];
  /** Distinct payment key hashes of the inputs; each must sign. */
  paymentKeyHashes: string[];
  fee: bigint;
  /** First slot at which the transaction is valid, or `null` when the body sets none. */
  invalidBefore: number | null;
  /** First slot at which the transaction is no longer valid. */
  ttl: number;
  /** The change output. */
  change: { address: string; lovelace: bigint; assets: ChainAsset[] };
  /** Vkey witnesses the fee was priced for. */
  witnessCount: number;
}

/** Why {@link buildDepositTx} refused. */
export type BuildDepositTxErrorCode =
  /** A parameter is missing or the wrong shape. */
  | 'INVALID_REQUEST'
  /** A message line is over 64 bytes of UTF-8. */
  | 'MESSAGE_LINE_TOO_LONG'
  /** The payment is below the minimum ada its output needs. */
  | 'PAYMENT_BELOW_MIN_UTXO'
  /** No candidate is an unspent, datum-free, script-free output at the proposer's key address. */
  | 'NO_ELIGIBLE_INPUTS'
  /** The required input is not among the eligible candidates. */
  | 'REQUIRED_INPUT_UNAVAILABLE'
  /** The eligible candidates do not cover the deposit, the fee and a change output. */
  | 'INSUFFICIENT_FUNDS'
  /** Covering the deposit would take more than {@link DEPOSIT_MAX_INPUTS} inputs. */
  | 'TOO_MANY_INPUTS'
  /** The tip is outside the window, or the validity interval would be empty. */
  | 'OUTSIDE_WINDOW'
  /** The change output would hold more value than one output may. */
  | 'CHANGE_VALUE_TOO_LARGE'
  /** The signed transaction would exceed the maximum transaction size. */
  | 'TX_TOO_LARGE'
  /** The built transaction fails {@link assertDepositTxShape}. */
  | 'SHAPE_INVALID';

/** The result of {@link buildDepositTx}. */
export type BuildDepositTxResult =
  { ok: true; tx: DepositTxRecord } | { ok: false; code: BuildDepositTxErrorCode; message: string };

/** What {@link assertDepositTxShape} checks a transaction against. */
export interface DepositTxExpectation {
  requirement: DepositRequirement;
  /** The inputs as stored at build time, in selection order. */
  inputs: readonly ChainUtxo[];
  /** The validity end stored at build time. */
  ttl: number;
  /** The validity start stored at build time; `null` or absent when the body sets none. */
  invalidBefore?: number | null;
  protocolParams: DepositProtocolParams;
}

/** A rule a transaction broke, with a stable code. */
export interface DepositShapeViolation {
  code:
    | 'INVALID_EXPECTATION'
    | 'TX_UNDECODABLE'
    | 'TX_FLAG_INVALID'
    | 'BODY_KEY_UNEXPECTED'
    | 'BODY_KEY_MISSING'
    | 'INPUTS_MISMATCH'
    | 'INPUT_NOT_ELIGIBLE'
    | 'OUTPUTS_MISMATCH'
    | 'PAYMENT_OUTPUT_MISMATCH'
    | 'CHANGE_OUTPUT_MISMATCH'
    | 'OUTPUT_BELOW_MIN_UTXO'
    | 'OUTPUT_VALUE_TOO_LARGE'
    | 'VALUE_NOT_CONSERVED'
    | 'FEE_BELOW_MINIMUM'
    | 'FEE_ABOVE_CAP'
    | 'TTL_MISMATCH'
    | 'VALIDITY_START_MISMATCH'
    | 'AUXILIARY_DATA_MISMATCH'
    | 'REQUIRED_SIGNERS_MISMATCH'
    | 'DONATION_MISMATCH'
    | 'WITNESS_SET_NOT_VKEY_ONLY'
    | 'TX_TOO_LARGE';
  message: string;
}

/** The result of {@link assertDepositTxShape}. */
export type DepositShapeResult =
  { ok: true; txId: string; fee: bigint } | { ok: false; violations: DepositShapeViolation[] };

/** A verification key and its signature, both as hex. */
export interface VkeyWitness {
  /** 32-byte Ed25519 public key. */
  vkey: string;
  /** 64-byte Ed25519 signature over the body hash. */
  signature: string;
}

/** Inputs to {@link assembleDepositTx}. */
export interface AssembleDepositTxParams {
  /** What the stored transaction must satisfy; checked again here. */
  expected: DepositTxExpectation;
  /** The stored body bytes. */
  bodyHex: string;
  /** The stored auxiliary data bytes. */
  auxiliaryDataHex: string;
  /** What the wallet returned: a witness set or a whole transaction, as hex. */
  walletWitness: string;
  /** The co-signer's witness over the body hash. Without it only the wallet's witnesses are checked. */
  cosignerWitness?: VkeyWitness | null;
}

/** Why {@link assembleDepositTx} refused. */
export type AssembleDepositTxErrorCode =
  /** A parameter is missing or the wrong shape. */
  | 'INVALID_REQUEST'
  /** The stored transaction fails {@link assertDepositTxShape}. */
  | 'SHAPE_INVALID'
  /** The wallet's answer is neither a witness set nor a transaction. */
  | 'WITNESS_UNDECODABLE'
  /** An input's payment key has no valid witness. */
  | 'WITNESS_MISSING'
  /** Every input's payment key signed and only the stake key's witness is missing. */
  | 'STAKE_KEY_NOT_SIGNED'
  /** The co-signer witness is not the co-signer key's valid signature over the body. */
  | 'COSIGNER_WITNESS_INVALID'
  /** The assembled transaction needs a higher fee than its body pays. */
  | 'FEE_BELOW_MINIMUM'
  /** The assembled transaction exceeds the maximum transaction size. */
  | 'TX_TOO_LARGE';

/** The result of {@link assembleDepositTx}. */
export type AssembleDepositTxResult =
  | {
      ok: true;
      /** The wallet's witnesses passed; no co-signer witness was given. */
      stage: 'checked';
      txId: string;
      /** The wallet witnesses kept. */
      witnesses: VkeyWitness[];
      /** Those witnesses as a witness set. */
      witnessSetHex: string;
    }
  | {
      ok: true;
      /** The final transaction is assembled. */
      stage: 'assembled';
      txId: string;
      /** Every witness in the final transaction. */
      witnesses: VkeyWitness[];
      witnessSetHex: string;
      /** The stored body, this witness set and the stored auxiliary data. */
      txHex: string;
    }
  | {
      ok: false;
      code: AssembleDepositTxErrorCode;
      message: string;
      /** Key hashes, as hex, that a valid witness was needed for and not found. */
      missingKeyHashes: string[];
      /** Shape rules broken, for `SHAPE_INVALID`. */
      violations: DepositShapeViolation[];
    };

/** A UUID in its canonical form: lowercase hex in groups of 8, 4, 4, 4 and 12. */
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The message identifier of a vote: blake2b-256 over the UTF-8 bytes of the instance
 * id followed by the UTF-8 bytes of the vote id, as lowercase hex. A deposit
 * transaction carries it as the last line of its CIP-20 message.
 *
 * One instance id and one vote id give one code. The instance id must be
 * spelled in its canonical form, so two spellings of one id cannot give two
 * codes.
 *
 * @param instanceId - The instance's UUID, canonical: 36 lowercase characters, 8-4-4-4-12.
 * @param voteId - The vote's id as the API gives it; not empty.
 * @returns 64 lowercase hex characters.
 * @throws Error if `instanceId` is not a canonical UUID, or `voteId` is empty
 *   or holds a lone surrogate, which has no UTF-8 form.
 *
 * @example
 * ```ts
 * // The same as: printf '%s' "$INSTANCE_ID$VOTE_ID" | b2sum -l 256
 * const code = depositCode('3f2b8c1e-7a4d-4e9b-9c2f-5d6e7a8b9c0d', '6650f1c2a9e4b1d2c3e4f5a6');
 * ```
 */
export function depositCode(instanceId: string, voteId: string): string {
  if (typeof instanceId !== 'string' || !CANONICAL_UUID.test(instanceId)) {
    throw new Error('instanceId must be a lowercase UUID in 8-4-4-4-12 form');
  }
  const vote = typeof voteId === 'string' ? Buffer.from(voteId, 'utf8') : null;
  // A lone surrogate does not survive UTF-8, so two such ids could share a code.
  if (!vote || vote.length === 0 || vote.toString('utf8') !== voteId) {
    throw new Error('voteId must be a non-empty, well-formed string');
  }
  return blake2b256Hex(Buffer.concat([Buffer.from(instanceId, 'utf8'), vote]));
}

/**
 * The highest fee a deposit transaction may pay: the fee of a transaction of
 * the maximum size, `minFeeA * maxTxSize + minFeeB`. A transaction the ledger
 * accepts by size never needs more.
 *
 * @param params - Protocol parameters, for example from `fetchProtocolParams`.
 * @returns The cap in lovelace.
 * @throws Error if a parameter is missing or not positive.
 *
 * @example
 * ```ts
 * // 44 * 16_384 + 155_381
 * depositFeeCap({ minFeeA: 44n, minFeeB: 155_381n, maxTxSize: 16_384 }); // 876_277n
 * ```
 */
export function depositFeeCap(
  params: Pick<ProtocolParams, 'minFeeA' | 'minFeeB' | 'maxTxSize'>,
): bigint {
  const { minFeeA, minFeeB, maxTxSize } = params ?? {};
  if (
    typeof minFeeA !== 'bigint' ||
    minFeeA <= 0n ||
    typeof minFeeB !== 'bigint' ||
    minFeeB <= 0n
  ) {
    throw new Error('minFeeA and minFeeB must be positive bigints');
  }
  if (!Number.isSafeInteger(maxTxSize) || maxTxSize <= 0) {
    throw new Error('maxTxSize must be a positive integer');
  }
  return minFeeA * BigInt(maxTxSize) + minFeeB;
}

/** The message lines as written: the text lines, then the code. */
export function messageLines(message: DepositMessage): string[] {
  return [...message.lines, message.code];
}

/** The largest coin a transaction can carry: a CBOR unsigned integer holds at most 64 bits. */
const MAX_COIN = 2n ** 64n - 1n;

/** Bech32 prefix of a Shelley payment address by network id (CIP-5). */
const ADDRESS_PREFIX: Record<0 | 1, string> = { 0: 'addr_test', 1: 'addr' };

/**
 * Whether `payload` is exactly three variable-length naturals: a chain pointer
 * (CIP-19, Pointers, and its ABNF annex). Each natural is a run of bytes with
 * the top bit set, ended by one byte with the top bit clear.
 */
function isPointer(payload: Buffer): boolean {
  let naturals = 0;
  for (const byte of payload) if ((byte & 0x80) === 0) naturals++;
  return naturals === 3 && (payload[payload.length - 1] & 0x80) === 0;
}

/**
 * Decodes a bech32 Shelley payment address on the given network.
 *
 * The length must fit the header type (CIP-19, Shelley Addresses, and its ABNF
 * annex): a header byte, then a 28-byte payment part, then for types 0 to 3 a
 * 28-byte delegation part (57 bytes), for types 4 and 5 a chain pointer of
 * three variable-length naturals (at least 32 bytes), and for types 6 and 7
 * nothing (29 bytes).
 *
 * @returns The address bytes, or `null` if the prefix, header type, network
 *   tag or length does not fit.
 */
export function paymentAddressBytes(address: unknown, networkId: 0 | 1): Buffer | null {
  if (typeof address !== 'string') return null;
  let decoded: { prefix: string; words: number[] };
  try {
    decoded = bech32.decode(address, 1023);
  } catch {
    return null;
  }
  if (decoded.prefix !== ADDRESS_PREFIX[networkId]) return null;
  const bytes = Buffer.from(bech32.fromWords(decoded.words));
  if (bytes.length < 29 || bytes[0] >> 4 > 7 || (bytes[0] & 0x0f) !== networkId) return null;
  const type = bytes[0] >> 4;
  const fits =
    type <= 3
      ? bytes.length === 57
      : type <= 5
        ? isPointer(bytes.subarray(29))
        : bytes.length === 29;
  return fits ? bytes : null;
}

/**
 * Splits a CIP-19 type 0 address: header `0000nnnn`, a 28-byte payment key
 * hash, then a 28-byte stake key hash.
 *
 * @returns The two hashes as hex, or `null` for any other address type.
 */
export function baseKeyAddressParts(
  bytes: Buffer,
): { paymentKeyHash: string; stakeKeyHash: string } | null {
  if (bytes.length !== 57 || bytes[0] >> 4 !== 0) return null;
  return {
    paymentKeyHash: bytes.subarray(1, 29).toString('hex'),
    stakeKeyHash: bytes.subarray(29, 57).toString('hex'),
  };
}

/** `txhash#index` of an output. */
export function refOf(utxo: Pick<ChainUtxo, 'txHash' | 'index'>): string {
  return `${utxo.txHash.toLowerCase()}#${utxo.index}`;
}

/** Orders references as the ledger orders a set of inputs: by id bytes, then index. */
export function compareRefs(
  a: Pick<ChainUtxo, 'txHash' | 'index'>,
  b: Pick<ChainUtxo, 'txHash' | 'index'>,
): number {
  const ah = a.txHash.toLowerCase();
  const bh = b.txHash.toLowerCase();
  if (ah !== bh) return ah < bh ? -1 : 1;
  return a.index - b.index;
}

/** Why a candidate cannot be spent by a deposit, or `null` when it can. */
export function inputProblem(utxo: ChainUtxo, requirement: DepositRequirement): string | null {
  if (!parseUtxoRef(`${utxo?.txHash}#${utxo?.index}`)) return 'not a valid output reference';
  if (typeof utxo.lovelace !== 'bigint' || utxo.lovelace <= 0n) return 'no lovelace';
  if (utxo.spent !== false) return 'spent, or its spent state is not known';
  if (utxo.datumHash !== null || utxo.inlineDatum !== null) return 'carries a datum';
  if (utxo.referenceScriptHash !== null) return 'carries a reference script';
  if (!Array.isArray(utxo.assets)) return 'assets are not a list';
  for (const asset of utxo.assets) {
    if (
      !isHexOfLength(asset?.policyId, 28) ||
      typeof asset.assetName !== 'string' ||
      !hexToBytes(asset.assetName) ||
      asset.assetName.length > 64 ||
      typeof asset.quantity !== 'bigint' ||
      asset.quantity <= 0n
    ) {
      return 'an asset is malformed';
    }
  }
  const bytes = paymentAddressBytes(utxo.address, requirement.networkId);
  const parts = bytes ? baseKeyAddressParts(bytes) : null;
  if (!parts) return 'not a payment key and stake key address on this network';
  if (parts.stakeKeyHash !== requirement.stakeKeyHash.toLowerCase()) {
    return 'under another stake key';
  }
  return null;
}

/** Why a requirement cannot be built, with the build error code, or `null`. */
export function requirementProblem(
  requirement: DepositRequirement,
): { code: 'INVALID_REQUEST' | 'MESSAGE_LINE_TOO_LONG'; message: string } | null {
  const invalid = (message: string): { code: 'INVALID_REQUEST'; message: string } => ({
    code: 'INVALID_REQUEST',
    message,
  });
  const r = requirement;
  if (!r || (r.networkId !== 0 && r.networkId !== 1)) return invalid('networkId must be 0 or 1');
  if (!isHexOfLength(r.stakeKeyHash, 28)) return invalid('stakeKeyHash must be 28 bytes of hex');
  if (!isHexOfLength(r.cosignerKeyHash, 28)) {
    return invalid('cosignerKeyHash must be 28 bytes of hex');
  }
  if (r.stakeKeyHash.toLowerCase() === r.cosignerKeyHash.toLowerCase()) {
    return invalid('The co-signer key and the stake key must differ');
  }
  if (
    typeof r.treasuryDonation !== 'bigint' ||
    r.treasuryDonation < 0n ||
    r.treasuryDonation > MAX_COIN
  ) {
    return invalid('treasuryDonation must be a non-negative bigint of at most 64 bits');
  }
  if (r.payment !== null) {
    if (!r.payment || !paymentAddressBytes(r.payment.address, r.networkId)) {
      return invalid('payment.address must be a Shelley payment address on this network');
    }
    if (
      typeof r.payment.amount !== 'bigint' ||
      r.payment.amount <= 0n ||
      r.payment.amount > MAX_COIN
    ) {
      return invalid('payment.amount must be a positive bigint of at most 64 bits');
    }
  }
  if (r.treasuryDonation === 0n && r.payment === null) {
    return invalid('A transaction needs a treasury donation, an output to the address, or both');
  }
  const m = r.message;
  if (!m || !Array.isArray(m.lines) || m.lines.some((line) => typeof line !== 'string')) {
    return invalid('message.lines must be a list of strings');
  }
  if (typeof m.code !== 'string' || !/^[0-9a-f]{64}$/.test(m.code)) {
    return invalid('message.code must be 64 lowercase hex characters');
  }
  const long = m.lines.find(
    (line) => Buffer.byteLength(line, 'utf8') > DEPOSIT_MESSAGE_LINE_MAX_BYTES,
  );
  if (long !== undefined) {
    return {
      code: 'MESSAGE_LINE_TOO_LONG',
      message: `A message line is ${Buffer.byteLength(long, 'utf8')} bytes; the limit is ${DEPOSIT_MESSAGE_LINE_MAX_BYTES}`,
    };
  }
  return null;
}

/** Why protocol parameters are unusable, or `null`. */
export function paramsProblem(params: DepositProtocolParams): string | null {
  if (!params) return 'protocolParams are missing';
  for (const key of ['minFeeA', 'minFeeB', 'coinsPerUtxoByte'] as const) {
    if (typeof params[key] !== 'bigint' || params[key] <= 0n)
      return `${key} must be a positive bigint`;
  }
  for (const key of ['maxTxSize', 'maxValueSize'] as const) {
    if (!Number.isSafeInteger(params[key]) || params[key] <= 0) {
      return `${key} must be a positive integer`;
    }
  }
  return null;
}

/** Distinct payment key hashes of type 0 inputs, in input order. */
export function paymentKeyHashesOf(inputs: readonly ChainUtxo[], networkId: 0 | 1): string[] {
  const out: string[] = [];
  for (const input of inputs) {
    const bytes = paymentAddressBytes(input.address, networkId);
    const parts = bytes ? baseKeyAddressParts(bytes) : null;
    if (parts && !out.includes(parts.paymentKeyHash)) out.push(parts.paymentKeyHash);
  }
  return out;
}

/** Every key hash that must sign: the inputs' payment keys, the co-signer and the stake key. */
export function requiredWitnessHashes(
  paymentKeyHashes: readonly string[],
  requirement: DepositRequirement,
): string[] {
  const all = [...paymentKeyHashes];
  for (const hash of [requirement.cosignerKeyHash, requirement.stakeKeyHash]) {
    const h = hash.toLowerCase();
    if (!all.includes(h)) all.push(h);
  }
  return all;
}

/** Adds up assets by policy and name. Keys are `policy.name` in lowercase hex. */
export function sumAssets(utxos: readonly ChainUtxo[]): Map<string, bigint> {
  const total = new Map<string, bigint>();
  for (const utxo of utxos) {
    for (const asset of utxo.assets) {
      const key = `${asset.policyId.toLowerCase()}.${asset.assetName.toLowerCase()}`;
      total.set(key, (total.get(key) ?? 0n) + asset.quantity);
    }
  }
  return total;
}

/** Minimum lovelace of an output whose serialized size is `outputBytes` (Babbage and later). */
export function minUtxoLovelace(outputBytes: number, coinsPerUtxoByte: bigint): bigint {
  return (160n + BigInt(outputBytes)) * coinsPerUtxoByte;
}
