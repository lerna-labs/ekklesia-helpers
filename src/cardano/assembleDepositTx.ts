/**
 * Checks a wallet's witnesses against a stored deposit transaction and
 * assembles the final transaction from the stored bytes.
 *
 * @module cardano/assembleDepositTx
 */

import { Ed25519Signature, PublicKey } from '@emurgo/cardano-serialization-lib-nodejs';

import { CborError, readCbor, setItems, uintKeyedMap, type CborNode } from './cborReader.js';
import { assertDepositTxShape } from './assertDepositTxShape.js';
import {
  paymentKeyHashesOf,
  type AssembleDepositTxErrorCode,
  type AssembleDepositTxParams,
  type AssembleDepositTxResult,
  type DepositShapeViolation,
  type VkeyWitness,
} from './depositTx.js';
import {
  blake2b224Hex,
  encodeVkeyWitnessSet,
  hexToBytes,
  isHexOfLength,
  joinTransaction,
  ledgerMinFee,
  type RawVkeyWitness,
} from './txBytes.js';

function refuse(
  code: AssembleDepositTxErrorCode,
  message: string,
  missingKeyHashes: string[] = [],
  violations: DepositShapeViolation[] = [],
): AssembleDepositTxResult {
  return { ok: false, code, message, missingKeyHashes, violations };
}

function verifies(witness: RawVkeyWitness, bodyHash: Buffer): boolean {
  try {
    return PublicKey.from_bytes(witness.vkey).verify(
      bodyHash,
      Ed25519Signature.from_bytes(witness.signature),
    );
  } catch {
    return false;
  }
}

/** The vkey witnesses in a witness set or a whole transaction, or `null` if it is neither. */
function walletVkeyWitnesses(hex: string): RawVkeyWitness[] | null {
  const bytes = hexToBytes(hex);
  if (!bytes || bytes.length === 0) return null;
  let root: CborNode;
  try {
    root = readCbor(bytes);
  } catch (error) {
    if (error instanceof CborError) return null;
    throw error;
  }
  // A whole transaction is [body, witness set, is valid, aux] (or three
  // elements, as some wallets return); its body is ignored.
  const witnessSet =
    root.kind === 'map'
      ? root
      : root.kind === 'array' && (root.items.length === 3 || root.items.length === 4)
        ? root.items[1]
        : null;
  const map = witnessSet ? uintKeyedMap(witnessSet) : null;
  if (!map) return null;
  const vkeys = map.get(0);
  if (!vkeys) return [];
  const items = setItems(vkeys);
  if (!items) return null;
  const out: RawVkeyWitness[] = [];
  for (const item of items) {
    if (item.kind !== 'array' || item.items.length !== 2) continue;
    const [vkey, signature] = item.items;
    if (vkey.kind !== 'bytes' || vkey.value.length !== 32) continue;
    if (signature.kind !== 'bytes' || signature.value.length !== 64) continue;
    out.push({ vkey: vkey.value, signature: signature.value });
  }
  return out;
}

function toHex(witnesses: RawVkeyWitness[]): VkeyWitness[] {
  return witnesses.map((w) => ({
    vkey: w.vkey.toString('hex'),
    signature: w.signature.toString('hex'),
  }));
}

function byVkey(a: RawVkeyWitness, b: RawVkeyWitness): number {
  return Buffer.compare(a.vkey, b.vkey);
}

/**
 * Checks what a wallet returned for a stored deposit transaction and, given
 * the co-signer's witness, assembles the final transaction.
 *
 * The wallet's answer may be a witness set or a whole transaction. Only its
 * vkey witnesses are read; a body it carries is ignored. A witness is kept
 * when its key hash is one of the inputs' payment key hashes or the stake key
 * hash and its signature verifies over the hash of the stored body, so a
 * wallet that re-encoded the body fails here. Every payment key and the stake
 * key need a kept witness; when only the stake key's is missing the refusal
 * is `STAKE_KEY_NOT_SIGNED`.
 *
 * The stored transaction is checked again with {@link assertDepositTxShape}.
 * Without `cosignerWitness` the result stops at stage `checked`. With it, the
 * co-signer's witness must be that key's valid signature over the body hash,
 * and the final transaction is the stored body bytes, the merged witness set
 * and the stored auxiliary data, never a re-serialized body. The minimum fee
 * recomputed from those final bytes must not exceed the fee in the body. The
 * transaction id is always the hash of the stored body.
 *
 * @param params - The expectation, the stored body and auxiliary data, the
 *   wallet's answer, and optionally the co-signer's witness.
 * @returns The kept witnesses (and at stage `assembled`, the final
 *   transaction), or a refusal with a stable code and the missing key hashes.
 *
 * @example
 * ```ts
 * const checked = assembleDepositTx({ expected, bodyHex, auxiliaryDataHex, walletWitness });
 * if (!checked.ok) return refuse(checked.code);
 * const cosignerWitness = await signStoredBody(intentId);
 * const final = assembleDepositTx({
 *   expected,
 *   bodyHex,
 *   auxiliaryDataHex,
 *   walletWitness: checked.witnessSetHex,
 *   cosignerWitness,
 * });
 * if (final.ok && final.stage === 'assembled') await submitTransaction(final.txHex);
 * ```
 */
export function assembleDepositTx(params: AssembleDepositTxParams): AssembleDepositTxResult {
  if (!params || typeof params !== 'object') return refuse('INVALID_REQUEST', 'params are missing');
  const body = hexToBytes(params.bodyHex);
  const aux = hexToBytes(params.auxiliaryDataHex);
  if (!body || body.length === 0 || !aux || aux.length === 0) {
    return refuse('INVALID_REQUEST', 'bodyHex and auxiliaryDataHex must be hex');
  }
  if (typeof params.walletWitness !== 'string') {
    return refuse('INVALID_REQUEST', 'walletWitness must be hex');
  }

  const unsigned = joinTransaction(body, Buffer.from([0xa0]), aux);
  const shape = assertDepositTxShape(unsigned.toString('hex'), params.expected);
  if (!shape.ok) {
    return refuse(
      'SHAPE_INVALID',
      'The stored transaction fails the required shape',
      [],
      shape.violations,
    );
  }
  const { requirement, inputs, protocolParams: pp } = params.expected;
  const bodyHash = Buffer.from(shape.txId, 'hex');

  const offered = walletVkeyWitnesses(params.walletWitness);
  if (!offered) {
    return refuse(
      'WITNESS_UNDECODABLE',
      "The wallet's answer is not a witness set or a transaction",
    );
  }
  const paymentKeyHashes = paymentKeyHashesOf(inputs, requirement.networkId);
  const stakeKeyHash = requirement.stakeKeyHash.toLowerCase();
  const needed = [...paymentKeyHashes];
  if (!needed.includes(stakeKeyHash)) needed.push(stakeKeyHash);

  const kept = new Map<string, RawVkeyWitness>();
  for (const witness of offered) {
    const keyHash = blake2b224Hex(witness.vkey);
    if (!needed.includes(keyHash) || kept.has(keyHash)) continue;
    if (verifies(witness, bodyHash)) kept.set(keyHash, witness);
  }
  const missing = needed.filter((hash) => !kept.has(hash));
  if (missing.length > 0) {
    const onlyStake =
      missing.length === 1 &&
      missing[0] === stakeKeyHash &&
      !paymentKeyHashes.includes(stakeKeyHash);
    return onlyStake
      ? refuse('STAKE_KEY_NOT_SIGNED', 'The wallet did not sign with the stake key', missing)
      : refuse('WITNESS_MISSING', 'A required key has no valid witness', missing);
  }

  const userWitnesses = [...kept.values()].sort(byVkey);
  if (!params.cosignerWitness) {
    return {
      ok: true,
      stage: 'checked',
      txId: shape.txId,
      witnesses: toHex(userWitnesses),
      witnessSetHex: encodeVkeyWitnessSet(userWitnesses).toString('hex'),
    };
  }

  const { vkey, signature } = params.cosignerWitness;
  const cosigner =
    isHexOfLength(vkey, 32) && isHexOfLength(signature, 64)
      ? { vkey: Buffer.from(vkey, 'hex'), signature: Buffer.from(signature, 'hex') }
      : null;
  const cosignerKeyHash = requirement.cosignerKeyHash.toLowerCase();
  if (
    !cosigner ||
    blake2b224Hex(cosigner.vkey) !== cosignerKeyHash ||
    !verifies(cosigner, bodyHash)
  ) {
    return refuse(
      'COSIGNER_WITNESS_INVALID',
      "The co-signer witness is not the co-signer key's signature over this body",
      [cosignerKeyHash],
    );
  }

  const all = [
    ...userWitnesses.filter((w) => blake2b224Hex(w.vkey) !== cosignerKeyHash),
    cosigner,
  ].sort(byVkey);
  const witnessSet = encodeVkeyWitnessSet(all);
  const final = joinTransaction(body, witnessSet, aux);
  const minFee = ledgerMinFee(final.length, pp.minFeeA, pp.minFeeB);
  if (minFee > shape.fee) {
    return refuse(
      'FEE_BELOW_MINIMUM',
      `The signed transaction needs ${minFee}; the body pays ${shape.fee}`,
    );
  }
  if (final.length > pp.maxTxSize) {
    return refuse('TX_TOO_LARGE', `The signed transaction is ${final.length} bytes`);
  }
  return {
    ok: true,
    stage: 'assembled',
    txId: shape.txId,
    witnesses: toHex(all),
    witnessSetHex: witnessSet.toString('hex'),
    txHex: final.toString('hex'),
  };
}
