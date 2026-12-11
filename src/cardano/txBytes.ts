/**
 * Byte-level helpers shared by the deposit builder, the shape assertion, the
 * assembler and the submitter, so all of them read and price a transaction
 * the same way.
 *
 * Internal to the package.
 *
 * @module cardano/txBytes
 */

import pkg from 'blakejs';
const { blake2b } = pkg;

import { CborError, readCbor, type CborNode } from './cborReader.js';

/** A Conway transaction split into the bytes of its four parts. */
export interface TxParts {
  /** The decoded top-level array. */
  root: CborNode & { kind: 'array' };
  body: Buffer;
  witnessSet: Buffer;
  isValid: boolean;
  /** `null` when the transaction carries no auxiliary data. */
  auxiliaryData: Buffer | null;
}

/**
 * Splits `[body, witness set, is valid, auxiliary data / nil]` into the bytes
 * each part was written as.
 *
 * @param bytes - A serialized Conway transaction.
 * @returns The parts.
 * @throws {@link CborError} if the bytes are not such a transaction.
 */
export function splitTransaction(bytes: Buffer): TxParts {
  const root = readCbor(bytes);
  if (root.kind !== 'array' || root.items.length !== 4) {
    throw new CborError('A transaction is a four-element array');
  }
  const [body, witnessSet, isValid, aux] = root.items;
  if (body.kind !== 'map' || witnessSet.kind !== 'map') {
    throw new CborError('Transaction body and witness set must be maps');
  }
  if (isValid.kind !== 'simple' || typeof isValid.value !== 'boolean') {
    throw new CborError('Transaction validity flag must be a boolean');
  }
  const noAux = aux.kind === 'simple' && aux.value === null;
  return {
    root,
    body: bytes.subarray(body.start, body.end),
    witnessSet: bytes.subarray(witnessSet.start, witnessSet.end),
    isValid: isValid.value,
    auxiliaryData: noAux ? null : bytes.subarray(aux.start, aux.end),
  };
}

/**
 * Joins the parts of a transaction without re-encoding any of them.
 *
 * @param body - Body bytes as stored.
 * @param witnessSet - Witness set bytes.
 * @param auxiliaryData - Auxiliary data bytes as stored, or `null`.
 * @returns The transaction bytes, with the validity flag set to `true`.
 */
export function joinTransaction(
  body: Buffer,
  witnessSet: Buffer,
  auxiliaryData: Buffer | null,
): Buffer {
  return Buffer.concat([
    Buffer.from([0x84]),
    body,
    witnessSet,
    Buffer.from([0xf5]),
    auxiliaryData ?? Buffer.from([0xf6]),
  ]);
}

/** blake2b-256 of `bytes`, as hex. Body hashes and auxiliary data hashes use it. */
export function blake2b256Hex(bytes: Uint8Array): string {
  return Buffer.from(blake2b(bytes, undefined, 32)).toString('hex');
}

/** blake2b-224 of `bytes`, as hex. Verification key hashes use it. */
export function blake2b224Hex(bytes: Uint8Array): string {
  return Buffer.from(blake2b(bytes, undefined, 28)).toString('hex');
}

function cborHead(major: number, length: number): Buffer {
  if (length < 24) return Buffer.from([(major << 5) | length]);
  if (length < 0x100) return Buffer.from([(major << 5) | 24, length]);
  return Buffer.from([(major << 5) | 25, length >> 8, length & 0xff]);
}

/** A verification key and its Ed25519 signature, as raw bytes. */
export interface RawVkeyWitness {
  vkey: Buffer;
  signature: Buffer;
}

/**
 * Encodes a witness set holding vkey witnesses only, as a map from 0 to a
 * definite-length list without the set tag.
 *
 * Fees are priced by encoding dummy witnesses with this same function, so the
 * size priced and the size submitted cannot drift apart.
 *
 * @param witnesses - The witnesses, written in the order given.
 * @returns The encoded witness set; an empty map when there are none.
 */
export function encodeVkeyWitnessSet(witnesses: readonly RawVkeyWitness[]): Buffer {
  if (witnesses.length === 0) return Buffer.from([0xa0]);
  const parts: Buffer[] = [Buffer.from([0xa1, 0x00]), cborHead(4, witnesses.length)];
  for (const { vkey, signature } of witnesses) {
    if (vkey.length !== 32 || signature.length !== 64) {
      throw new Error('A vkey witness is a 32-byte key and a 64-byte signature');
    }
    parts.push(Buffer.from([0x82, 0x58, 0x20]), vkey, Buffer.from([0x58, 0x40]), signature);
  }
  return Buffer.concat(parts);
}

/**
 * Encodes `count` zero-filled vkey witnesses. Every vkey witness has the same
 * encoded size, so this is the exact size of a real witness set of that count.
 *
 * @param count - Number of witnesses.
 * @returns The encoded witness set.
 */
export function dummyWitnessSet(count: number): Buffer {
  const dummy = { vkey: Buffer.alloc(32), signature: Buffer.alloc(64) };
  return encodeVkeyWitnessSet(Array.from({ length: count }, () => dummy));
}

/**
 * The ledger's minimum fee for a transaction that runs no scripts and spends
 * or references no reference scripts.
 *
 * The ledger sizes the three-element `[body, witnesses, auxiliary data]`
 * encoding (cardano-ledger `toCBORForSizeComputation`), which is the
 * serialized transaction less its one-byte validity flag.
 *
 * @param txLength - Length in bytes of the serialized transaction.
 * @param minFeeA - Lovelace per byte.
 * @param minFeeB - Fixed lovelace per transaction.
 * @returns The minimum fee in lovelace.
 */
export function ledgerMinFee(txLength: number, minFeeA: bigint, minFeeB: bigint): bigint {
  return minFeeA * BigInt(txLength - 1) + minFeeB;
}

/** Strict lowercase-or-uppercase hex of an exact byte length. */
export function isHexOfLength(value: unknown, bytes: number): value is string {
  return typeof value === 'string' && value.length === bytes * 2 && /^[0-9a-fA-F]*$/.test(value);
}

/** Parses hex into bytes, or `null` when it is not even-length hex. */
export function hexToBytes(value: unknown): Buffer | null {
  if (typeof value !== 'string' || value.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(value)) {
    return null;
  }
  return Buffer.from(value, 'hex');
}

/**
 * The transaction id of a serialized transaction: blake2b-256 of its body
 * bytes as written.
 *
 * @param txHex - The transaction as hex.
 * @returns The id as lowercase hex.
 * @throws {@link CborError} if the bytes are not a transaction.
 */
export function transactionIdOf(txHex: string): string {
  const bytes = hexToBytes(txHex);
  if (!bytes) throw new CborError('Transaction is not hex');
  return blake2b256Hex(splitTransaction(bytes).body);
}
