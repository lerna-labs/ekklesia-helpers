/**
 * Readers for provider response fields. Each returns `null` for a value that
 * is missing or the wrong shape, so a provider can report a malformed answer
 * as a failure instead of reading it as absence.
 *
 * Internal to the package.
 *
 * @module cardano/chainParse
 */

/** A non-negative integer given as a number or a decimal string, as `bigint`. */
export function readUint(value: unknown): bigint | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  }
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)) return BigInt(value);
  return null;
}

/** A non-negative integer that fits a JavaScript number. */
export function readSafeUint(value: unknown): number | null {
  const n = readUint(value);
  return n !== null && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : null;
}

/** A positive integer, as `bigint`. */
export function readPositive(value: unknown): bigint | null {
  const n = readUint(value);
  return n !== null && n > 0n ? n : null;
}

/** Hex of an exact byte length, lowercased. */
export function readHex(value: unknown, bytes: number): string | null {
  return typeof value === 'string' && value.length === bytes * 2 && /^[0-9a-fA-F]*$/.test(value)
    ? value.toLowerCase()
    : null;
}

/** Hex of any even length, lowercased. */
export function readAnyHex(value: unknown): string | null {
  return typeof value === 'string' && value.length % 2 === 0 && /^[0-9a-fA-F]*$/.test(value)
    ? value.toLowerCase()
    : null;
}

/** A plain object, or `null`. */
export function readRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
