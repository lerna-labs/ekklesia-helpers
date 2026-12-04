/**
 * Cardano native script (multisig and time lock) evaluation, decoding and hashing.
 *
 * Scripts use the portable cardano-cli JSON shape that Koios, Blockfrost and
 * Ekklesia exchange: `sig`, `all`, `any`, `atLeast`, `before` and `after`.
 *
 * Malformed input is a caller error, not a verdict: every function here throws
 * a {@link NativeScriptError} for it instead of returning `true` or `false`, so
 * a bad script is never read as satisfied or unsatisfied. Parsing, evaluation,
 * key collection and CBOR decoding all use explicit stacks, so a result never
 * depends on how deeply a script is nested or on the JavaScript stack.
 *
 * @module crypto/nativeScript
 */

import pkg from 'blakejs';
const { blake2bHex } = pkg;

/** An integer that is a `number` while it is a safe integer and a `bigint` beyond that. */
export type NativeScriptInteger = number | bigint;

/** A native script in the portable cardano-cli JSON shape. */
export type NativeScript =
  | { type: 'sig'; keyHash: string }
  | { type: 'all' | 'any'; scripts: NativeScript[] }
  | { type: 'atLeast'; required: NativeScriptInteger; scripts: NativeScript[] }
  | { type: 'before' | 'after'; slot: NativeScriptInteger };

/**
 * Names the rule that decides `before` and `after` time locks.
 *
 * - `cip88`: every time lock counts as satisfied, as in the Cardano Token
 *   Registry's `evaluatePolicy`. This mode applies that rule to CIP-88 and
 *   CIP-151 registrations, which define no time-lock rule of their own.
 * - `strict` with `slot`: time locks are evaluated as the ledger does for a
 *   transaction whose validity interval is exactly [slot, slot + 1).
 * - `strict` with `interval`: time locks are evaluated against the given
 *   validity interval, where `invalidBefore` is the first valid slot and
 *   `invalidHereafter` is the first slot that is no longer valid. An absent
 *   bound is unbounded, and the ledger fails a lock whose bound is absent, so
 *   `interval: {}` fails every time lock. An inverted interval is evaluated by
 *   the same rule, not rejected.
 *
 * `strict` takes `slot` or `interval`, never both and never neither.
 */
export type NativeScriptOptions =
  | { mode: 'cip88' }
  | { mode: 'strict'; slot: NativeScriptInteger }
  | {
      mode: 'strict';
      interval: { invalidBefore?: NativeScriptInteger; invalidHereafter?: NativeScriptInteger };
    };

/** Thrown for a malformed native script, signer set, option or CBOR encoding. */
export class NativeScriptError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'NativeScriptError';
  }
}

/** A validated script node. Children are indices of earlier nodes, so evaluation runs in one pass. */
interface Node {
  t: 'sig' | 'all' | 'any' | 'm' | 'before' | 'after';
  hash: string;
  n: bigint;
  slot: bigint;
  kids: number[];
}

const MAX_UINT64 = (1n << 64n) - 1n;
const MIN_INT64 = -(1n << 63n);
const MAX_INT64 = (1n << 63n) - 1n;
const regExpKeyHash = /^[0-9a-fA-F]{56}$/;
const regExpHexBytes = /^(?:[0-9a-fA-F]{2})*$/;
const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const own = (o: object, k: string): unknown =>
  hasOwn(o, k) ? (o as Record<string, unknown>)[k] : undefined;

function toBigInt(value: unknown, what: string): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) throw new NativeScriptError(`${what} must be an integer`);
    if (!Number.isSafeInteger(value)) {
      throw new NativeScriptError(`${what} is not a safe integer, so it must be given as a bigint`);
    }
    return BigInt(value);
  }
  throw new NativeScriptError(`${what} must be an integer`);
}

function toSlot(value: unknown, what: string): bigint {
  const slot = toBigInt(value, what);
  if (slot < 0n || slot > MAX_UINT64) {
    throw new NativeScriptError(`${what} must be between 0 and 2^64-1`);
  }
  return slot;
}

function toKeyHash(value: unknown, what: string): string {
  if (typeof value !== 'string' || !regExpKeyHash.test(value)) {
    throw new NativeScriptError(`${what} must be 56 hex characters`);
  }
  return value.toLowerCase();
}

/** Validates one script object and returns its node plus the child list still to visit. */
function open(script: unknown): { node: Node; list?: unknown[] } {
  if (typeof script !== 'object' || script === null || Array.isArray(script)) {
    throw new NativeScriptError('Native script must be an object');
  }
  const type = own(script, 'type');
  const node: Node = { t: 'sig', hash: '', n: 0n, slot: 0n, kids: [] };
  const children = (): unknown[] => {
    const list = own(script, 'scripts');
    if (!Array.isArray(list)) {
      throw new NativeScriptError(`${String(type)} script requires a scripts array`);
    }
    return list;
  };
  switch (type) {
    case 'sig':
      node.hash = toKeyHash(own(script, 'keyHash'), 'keyHash');
      return { node };
    case 'all':
    case 'any':
      node.t = type;
      return { node, list: children() };
    case 'atLeast': {
      node.t = 'm';
      node.n = toBigInt(own(script, 'required'), 'required');
      if (node.n < MIN_INT64 || node.n > MAX_INT64) {
        throw new NativeScriptError('required must be between -2^63 and 2^63-1');
      }
      return { node, list: children() };
    }
    case 'before':
    case 'after':
      node.t = type;
      node.slot = toSlot(own(script, 'slot'), 'slot');
      return { node };
    default:
      throw new NativeScriptError(`Unknown native script type: ${String(type)}`);
  }
}

/**
 * Validates the whole script with an explicit stack and returns its nodes in post-order.
 * Each object is parsed once, so a shared subtree costs one node, and an object reached
 * again while it is still being parsed is a cycle.
 */
function parse(script: unknown): Node[] {
  const nodes: Node[] = [];
  const done = new Map<object, number>();
  const onPath = new Set<object>();
  const stack: Array<{ src: object; node: Node; list: unknown[]; i: number }> = [];
  const root = open(script);
  if (!root.list) return [root.node];
  stack.push({ src: script as object, node: root.node, list: root.list, i: 0 });
  onPath.add(script as object);
  while (stack.length > 0) {
    const top = stack[stack.length - 1];
    if (top.i < top.list.length) {
      const index = top.i++;
      if (!(index in top.list)) {
        throw new NativeScriptError('scripts must not contain empty slots');
      }
      const raw = top.list[index];
      if (typeof raw === 'object' && raw !== null) {
        const seen = done.get(raw);
        if (seen !== undefined) {
          top.node.kids.push(seen);
          continue;
        }
        if (onPath.has(raw)) throw new NativeScriptError('Native script contains a cycle');
      }
      const child = open(raw);
      if (child.list) {
        onPath.add(raw as object);
        stack.push({ src: raw as object, node: child.node, list: child.list, i: 0 });
      } else {
        const at = nodes.push(child.node) - 1;
        done.set(raw as object, at);
        top.node.kids.push(at);
      }
    } else {
      stack.pop();
      onPath.delete(top.src);
      const at = nodes.push(top.node) - 1;
      done.set(top.src, at);
      if (stack.length > 0) stack[stack.length - 1].node.kids.push(at);
    }
  }
  return nodes;
}

function parseSigners(signerKeyHashes: unknown): Set<string> {
  if (
    typeof signerKeyHashes !== 'object' ||
    signerKeyHashes === null ||
    typeof (signerKeyHashes as { [Symbol.iterator]?: unknown })[Symbol.iterator] !== 'function'
  ) {
    throw new NativeScriptError('Signer key hashes must be an iterable of strings');
  }
  const signers = new Set<string>();
  for (const h of signerKeyHashes as Iterable<unknown>) {
    signers.add(toKeyHash(h, 'Signer key hash'));
  }
  return signers;
}

/** Validated time-lock rule: `lax` counts every lock as satisfied, otherwise the bounds apply. */
export interface ReadOptions {
  readonly lax: boolean;
  readonly start: bigint | undefined;
  readonly end: bigint | undefined;
}

/**
 * Reads and validates options once into an internal value. Internal: callers that
 * need to fail closed before any other work use it, and it is not in the barrels.
 *
 * @throws {@link NativeScriptError} when the options are missing or invalid.
 */
export function readNativeScriptOptions(options: unknown): ReadOptions {
  return guarded(() => readOptionsUnguarded(options));
}

/** Describes a value for an error message without ever throwing. */
function describe(value: unknown): string {
  try {
    return typeof value === 'symbol' ? value.toString() : String(value);
  } catch {
    return typeof value;
  }
}

function assertOnlyKeys(target: object, allowed: readonly string[], what: string): void {
  for (const key of Reflect.ownKeys(target)) {
    if (typeof key !== 'string' || !allowed.includes(key)) {
      throw new NativeScriptError(`Unexpected key ${describe(key)} in ${what}`);
    }
  }
}

function readOptionsUnguarded(options: unknown): ReadOptions {
  if (typeof options !== 'object' || options === null) {
    throw new NativeScriptError('options with a mode of cip88 or strict are required');
  }
  const mode = own(options, 'mode');
  if (mode === 'cip88') {
    assertOnlyKeys(options, ['mode'], 'options');
    return { lax: true, start: undefined, end: undefined };
  }
  if (mode !== 'strict') throw new NativeScriptError(`Unknown mode: ${describe(mode)}`);
  assertOnlyKeys(options, ['mode', 'slot', 'interval'], 'options');
  const hasSlot = hasOwn(options, 'slot');
  const hasInterval = hasOwn(options, 'interval');
  if (hasSlot && hasInterval) {
    throw new NativeScriptError('strict mode takes a slot or an interval, not both');
  }
  if (!hasSlot && !hasInterval) {
    throw new NativeScriptError('strict mode requires a slot or an interval');
  }
  if (hasSlot) {
    const s = toSlot(own(options, 'slot'), 'options.slot');
    return { lax: false, start: s, end: s + 1n };
  }
  const interval = own(options, 'interval');
  if (typeof interval !== 'object' || interval === null || Array.isArray(interval)) {
    throw new NativeScriptError('options.interval must be a plain object');
  }
  const proto: unknown = Object.getPrototypeOf(interval);
  if (proto !== Object.prototype && proto !== null) {
    throw new NativeScriptError('options.interval must be a plain object');
  }
  assertOnlyKeys(interval, ['invalidBefore', 'invalidHereafter'], 'options.interval');
  const before = own(interval, 'invalidBefore');
  const hereafter = own(interval, 'invalidHereafter');
  return {
    lax: false,
    start: before === undefined ? undefined : toSlot(before, 'options.interval.invalidBefore'),
    end:
      hereafter === undefined ? undefined : toSlot(hereafter, 'options.interval.invalidHereafter'),
  };
}

/** Converts an unexpected failure into a NativeScriptError that says what it was. */
function guarded<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof NativeScriptError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new NativeScriptError(
      `Unexpected failure while processing the native script: ${detail}`,
      {
        cause: error,
      },
    );
  }
}

function evaluate(nodes: Node[], signers: Set<string>, rule: ReadOptions): boolean {
  const holds: boolean[] = new Array<boolean>(nodes.length);
  nodes.forEach((node, i) => {
    switch (node.t) {
      case 'sig':
        holds[i] = signers.has(node.hash);
        break;
      case 'all':
        holds[i] = node.kids.every((k) => holds[k]);
        break;
      case 'any':
        holds[i] = node.kids.some((k) => holds[k]);
        break;
      case 'm': {
        // cardano-ledger eras/allegra/impl/src/Cardano/Ledger/Allegra/Scripts.hs,
        // evalTimelock: isValidMOf is true whenever n <= 0, including a negative n
        // and an empty child list, and false when fewer than n children hold.
        let count = 0n;
        for (const k of node.kids) if (holds[k]) count++;
        holds[i] = node.n <= count;
        break;
      }
      case 'after':
        // Mode cip88 counts every time lock as satisfied. Mode strict applies the ledger
        // rule, from evalTimelock (eras/allegra/impl/src/Cardano/Ledger/Allegra/Scripts.hs,
        // lines 515 and 492-494): RequireTimeStart holds when the transaction's start is
        // present and lockStart <= txStart. An absent start fails.
        holds[i] = rule.lax || (rule.start !== undefined && node.slot <= rule.start);
        break;
      case 'before':
        // RequireTimeExpire holds (lines 516 and 497-499) when the transaction's expiry is
        // present and txExpiry <= lockExpiry. A slot is the interval [slot, slot + 1).
        holds[i] = rule.lax || (rule.end !== undefined && rule.end <= node.slot);
        break;
    }
  });
  return holds[nodes.length - 1];
}

/**
 * Evaluates a native script against a set of verified signer key hashes.
 *
 * Non-time semantics match the Cardano ledger: `sig` is membership, `all`
 * needs every child (an empty `all` holds), `any` needs one child (an empty
 * `any` fails), and `atLeast` needs at least `required` satisfied children. A
 * `required` of zero or less always holds, and one above the child count never
 * does. The required `options` choose the time-lock rule. Mode `cip88` counts
 * every `before` and `after` as satisfied, as the Cardano Token Registry's
 * `evaluatePolicy` does, and applies that rule to CIP-88 and CIP-151
 * registrations, which define no time-lock rule of their own.
 * Mode `strict` follows the ledger's `evalTimelock` for a validity interval: `after X`
 * holds when the interval's start is present and `X <= invalidBefore`, and `before X`
 * holds when its end is present and `invalidHereafter <= X`. Give the interval as
 * `slot` (the interval [slot, slot + 1)) or as `interval: { invalidBefore?,
 * invalidHereafter? }`, where an absent bound fails the locks that need it. Options must
 * carry only the keys for their mode, and `interval` must be a plain object with only
 * those two keys, so a misspelled key throws instead of reading as an absent bound.
 * Hashes are compared case-insensitively. The whole script is validated before
 * it is evaluated, so a malformed branch is never skipped. Evaluation uses no
 * recursion, so nesting depth does not change the result. Each script object is
 * parsed once, so a shared subtree costs one node, and a cyclic object throws. A cycle
 * means the same object reached again while it is still being parsed. Input must be
 * finite: an accessor or Proxy that returns a fresh object on every read can build an
 * endless tree that this check cannot see, and JSON and CBOR input can never do that.
 *
 * @param script - The script in the portable JSON shape. Fields are read only as own properties.
 * @param signerKeyHashes - Any iterable of key hashes (56 hex characters) whose signatures were verified.
 * @param options - The time-lock rule, as {@link NativeScriptOptions}. Required, so every caller states one.
 * @returns `true` when the signers satisfy the script.
 * @throws {@link NativeScriptError} for a missing or unknown `mode`, a `strict`
 *   mode with both or neither of `slot` and `interval`, an invalid slot or bound, an unknown `type`, a missing, non-array or sparse
 *   `scripts`, a non-integer or unsafe `required` or slot, a slot outside 0 to
 *   2^64-1, a `required` outside the int64 range, a key hash that is not 56 hex
 *   characters, or signers that are not an iterable of such hashes.
 *
 * @example
 * ```ts
 * const script = {
 *   type: 'all',
 *   scripts: [
 *     { type: 'any', scripts: [{ type: 'sig', keyHash: k1 }, { type: 'sig', keyHash: k2 }] },
 *     { type: 'sig', keyHash: k3 },
 *   ],
 * } as const;
 * evaluateNativeScript(script, [k1, k3], { mode: 'cip88' }); // true
 * evaluateNativeScript(script, [k1, k2], { mode: 'cip88' }); // false
 * ```
 */
export function evaluateNativeScript(
  script: NativeScript,
  signerKeyHashes: Iterable<string>,
  options: NativeScriptOptions,
): boolean {
  return guarded(() => {
    const rule = readNativeScriptOptions(options);
    const nodes = parse(script);
    const signers = parseSigners(signerKeyHashes);
    return evaluate(nodes, signers, rule);
  });
}

/**
 * A script and options read once, so a guard and a verdict cannot see different input.
 * Internal: not exported from the barrels.
 */
export interface PreparedNativeScript {
  /** True when an empty signer set does not satisfy the script. */
  requiresSignature: boolean;
  /** Every key hash in the parsed script, lowercase and without duplicates. */
  keyHashes: string[];
  /** Evaluates the same parsed script under the same options. */
  evaluate(signerKeyHashes: Iterable<string>): boolean;
}

/**
 * Parses the script once against already-read options.
 *
 * @throws {@link NativeScriptError} for a malformed script.
 */
export function prepareNativeScript(script: unknown, rule: ReadOptions): PreparedNativeScript {
  return guarded(() => {
    const nodes = parse(script);
    return {
      requiresSignature: !evaluate(nodes, new Set(), rule),
      keyHashes: [...new Set(nodes.filter((n) => n.t === 'sig').map((n) => n.hash))],
      evaluate: (signers) => guarded(() => evaluate(nodes, parseSigners(signers), rule)),
    };
  });
}

/**
 * Tells whether a native script needs at least one signature.
 *
 * A script that holds with no signers, such as `any [sig, before X]` in mode
 * `cip88`, or in mode `strict` with an interval that ends at or before X, or `atLeast 0`, has no owner.
 * Use this as a guard before accepting a registration for the script.
 *
 * @param script - The script in the portable JSON shape.
 * @param options - The time-lock rule, as in {@link evaluateNativeScript}. Required.
 * @returns `true` when an empty signer set does not satisfy the script.
 * @throws {@link NativeScriptError} for a malformed script or option, or a cyclic script.
 *
 * @example
 * ```ts
 * nativeScriptRequiresSignature({ type: 'sig', keyHash: k1 }, { mode: 'cip88' }); // true
 * nativeScriptRequiresSignature({ type: 'atLeast', required: 0, scripts: [] }, { mode: 'cip88' }); // false
 * ```
 */
export function nativeScriptRequiresSignature(
  script: NativeScript,
  options: NativeScriptOptions,
): boolean {
  return guarded(
    () => prepareNativeScript(script, readNativeScriptOptions(options)).requiresSignature,
  );
}

/**
 * Lists every key hash that appears in a native script.
 *
 * @param script - The script in the portable JSON shape. A bare `sig` root is accepted.
 * @returns The `sig` key hashes at any depth, lowercase and without duplicates, in order of first appearance.
 * @throws {@link NativeScriptError} for a malformed script.
 *
 * @example
 * ```ts
 * nativeScriptKeyHashes({ type: 'sig', keyHash: k1 }); // [k1]
 * ```
 */
export function nativeScriptKeyHashes(script: NativeScript): string[] {
  return guarded(() => [
    ...new Set(
      parse(script)
        .filter((n) => n.t === 'sig')
        .map((n) => n.hash),
    ),
  ]);
}

function toBytes(input: Uint8Array | string): Buffer {
  if (typeof input === 'string') {
    if (!regExpHexBytes.test(input)) throw new NativeScriptError('Script hex is invalid');
    return Buffer.from(input, 'hex');
  }
  if (!(input instanceof Uint8Array)) {
    throw new NativeScriptError('Script must be bytes or a hex string');
  }
  return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
}

function simplify(value: bigint): NativeScriptInteger {
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(value)
    : value;
}

/**
 * A reader for exactly the CBOR the ledger's `native_script` decoder accepts.
 *
 * Sources, all in IntersectMBO/cardano-ledger unless noted:
 * - `eras/allegra/impl/src/Cardano/Ledger/Allegra/Scripts.hs`, `DecCBOR (Annotator
 *   (TimelockRaw era))` (`decRaw`): a `Summands` record, tag 0 to 5, then the fields.
 *   Conway uses this same Timelock type for its native scripts.
 * - `libs/cardano-ledger-binary/src/Cardano/Ledger/Binary/Decoding/Decoder.hs`:
 *   `decodeRecordSum` and `decodeListLikeT` take `decodeListLenOrIndef`, so the
 *   record may be definite or indefinite, a definite length must equal the field
 *   count, and an indefinite one must end at a break. `decodeStrictSeq` is
 *   documented as the same for all versions and also takes either length form.
 *   `decodeWord`, `decodeWord64` and `decodeInt` are the plain cborg decoders, and
 *   `decodeBytes` is `decodeBytesDefinite` below protocol version 12 (Conway is 9 to 11).
 * - `libs/cardano-ledger-binary/.../Decoding/DecCBOR.hs`: the key hash is a `Hash`,
 *   decoded as `decodeBytes` and then packed by `packByteString`, which fails unless
 *   the length is exactly 28 (cardano-base, `PackedBytes/Internal.hs`).
 * - cborg `Codec/CBOR/Read.hs` (`tryConsumeWord`, `tryConsumeWord64`, `tryConsumeInt`,
 *   `tryConsumeListLenOrIndef`, `tryConsumeBytes`): integers are accepted in any
 *   argument width, so non-minimal encodings pass; only major types 0 and 1 are ints,
 *   so tags (bignums) and floats are rejected; a uint above the target type's maximum
 *   fails.
 */
class Reader {
  pos = 0;
  constructor(private readonly buf: Buffer) {}

  get done(): boolean {
    return this.pos >= this.buf.length;
  }

  private need(count: number, what: string): void {
    if (this.pos + count > this.buf.length) {
      throw new NativeScriptError(`Script is truncated while reading ${what}`);
    }
  }

  /** Reads an initial byte and its argument. `value` is undefined for the indefinite marker. */
  head(what: string): { major: number; value: bigint | undefined } {
    this.need(1, what);
    const initial = this.buf[this.pos++];
    const major = initial >> 5;
    const info = initial & 0x1f;
    if (info < 24) return { major, value: BigInt(info) };
    if (info === 31) return { major, value: undefined };
    if (info > 27) {
      throw new NativeScriptError(`Script has a reserved CBOR header while reading ${what}`);
    }
    const width = 1 << (info - 24);
    this.need(width, what);
    let value = 0n;
    for (let i = 0; i < width; i++) value = (value << 8n) | BigInt(this.buf[this.pos + i]);
    this.pos += width;
    return { major, value };
  }

  /** CBOR unsigned integer in the uint64 range, as cborg `decodeWord` and `decodeWord64` read it. */
  uint(what: string): bigint {
    const { major, value } = this.head(what);
    if (major !== 0 || value === undefined) {
      throw new NativeScriptError(`${what} is not an unsigned integer`);
    }
    return value;
  }

  /** CBOR integer in the int64 range, as cborg `decodeInt` reads it. */
  int(what: string): bigint {
    const { major, value } = this.head(what);
    if ((major !== 0 && major !== 1) || value === undefined) {
      throw new NativeScriptError(`${what} is not an integer`);
    }
    const n = major === 0 ? value : -1n - value;
    if (n < MIN_INT64 || n > MAX_INT64) throw new NativeScriptError(`${what} is out of range`);
    return n;
  }

  /** CBOR array header. Returns the element count, or undefined for an indefinite array. */
  array(what: string): number | undefined {
    const { major, value } = this.head(what);
    if (major !== 4) throw new NativeScriptError(`${what} is not a CBOR array`);
    if (value === undefined) return undefined;
    if (value > MAX_INT64) throw new NativeScriptError(`${what} length is out of range`);
    // A count beyond the remaining bytes cannot be satisfied: every element takes a byte.
    if (value > BigInt(this.buf.length - this.pos)) {
      throw new NativeScriptError(`Script is truncated while reading ${what}`);
    }
    return Number(value);
  }

  /** A definite-length byte string of exactly `length` bytes. */
  bytes(length: number, what: string): Buffer {
    const { major, value } = this.head(what);
    if (major !== 2 || value === undefined) {
      throw new NativeScriptError(`${what} is not a definite-length byte string`);
    }
    if (value !== BigInt(length)) {
      throw new NativeScriptError(`${what} must be exactly ${length} bytes`);
    }
    this.need(length, what);
    const out = this.buf.subarray(this.pos, this.pos + length);
    this.pos += length;
    return out;
  }

  /** Consumes a break (0xff) if it is next. */
  breakNext(): boolean {
    if (this.buf[this.pos] === 0xff && this.pos < this.buf.length) {
      this.pos++;
      return true;
    }
    return false;
  }

  expectBreak(what: string): void {
    this.need(1, what);
    if (!this.breakNext()) throw new NativeScriptError(`${what} has excess items`);
  }
}

interface Frame {
  tag: 1 | 2 | 3;
  indefiniteRecord: boolean;
  required: bigint;
  /** Elements left to read in the child list, or undefined while it is indefinite. */
  remaining: number | undefined;
  children: NativeScript[];
}

/** Opens one `native_script` record: a finished leaf, or a frame for a container. */
function openRecord(r: Reader): { leaf?: NativeScript; frame?: Frame } {
  const length = r.array('Native script');
  const tag = r.uint('Native script tag');
  const fieldsOf = (fields: number): void => {
    // The record holds the tag plus its fields. A definite length must match exactly.
    if (length !== undefined && length !== fields + 1) {
      throw new NativeScriptError(`Native script tag ${tag} needs ${fields} fields`);
    }
  };
  const close = (): void => {
    if (length === undefined) r.expectBreak('Native script');
  };
  switch (tag) {
    case 0n: {
      fieldsOf(1);
      const hash = r.bytes(28, 'Key hash').toString('hex');
      close();
      return { leaf: { type: 'sig', keyHash: hash } };
    }
    case 4n:
    case 5n: {
      fieldsOf(1);
      const slot = simplify(r.uint('Slot'));
      close();
      return { leaf: { type: tag === 4n ? 'after' : 'before', slot } };
    }
    case 1n:
    case 2n:
    case 3n: {
      fieldsOf(tag === 3n ? 2 : 1);
      const required = tag === 3n ? r.int('Required count') : 0n;
      const remaining = r.array('Native script list');
      return {
        frame: {
          tag: Number(tag) as 1 | 2 | 3,
          indefiniteRecord: length === undefined,
          required,
          remaining,
          children: [],
        },
      };
    }
    default:
      throw new NativeScriptError(`Unknown native script tag: ${tag}`);
  }
}

function build(frame: Frame): NativeScript {
  if (frame.tag === 3) {
    return { type: 'atLeast', required: simplify(frame.required), scripts: frame.children };
  }
  return { type: frame.tag === 1 ? 'all' : 'any', scripts: frame.children };
}

/**
 * Decodes a CBOR native script into the portable JSON shape.
 *
 * Accepts exactly what the ledger's native script decoder accepts for Conway
 * (see the sources listed on the reader above): an array of the tag and its
 * fields, tags 0 to 3 as `sig`, `all`, `any` and `atLeast`, tag 4
 * (`invalid_before`) as `after` and tag 5 (`invalid_hereafter`) as `before`.
 * Arrays may use definite or indefinite length, and integers may use any
 * argument width, as the ledger allows. Tags, floats and bignums are not
 * integers there and are rejected, as are an unknown script tag, a wrong field
 * count, a key hash that is not a definite-length 28-byte string, trailing
 * bytes, and anything after the one script. Slots (uint64) and `required`
 * (int64) are `number` when they are safe integers and `bigint` beyond that, so
 * no precision is lost. Decoding uses an explicit stack, so depth never matters.
 *
 * @param bytes - The script CBOR, as bytes or a hex string.
 * @returns The script in the portable shape.
 * @throws {@link NativeScriptError} when the input is not a well-formed native script,
 *   or is not bytes or a valid hex string.
 *
 * @example
 * ```ts
 * decodeNativeScript('8200581c4bdb4c5017cdcb50c001af21d2488ed2e741df55b252dd3ab2482050');
 * // { type: 'sig', keyHash: '4bdb4c50...2050' }
 * ```
 */
export function decodeNativeScript(bytes: Uint8Array | string): NativeScript {
  return guarded(() => {
    const buf = toBytes(bytes);
    if (buf.length === 0) throw new NativeScriptError('Script is empty');
    const r = new Reader(buf);
    const stack: Frame[] = [];
    let done: NativeScript | undefined;
    let next: { leaf?: NativeScript; frame?: Frame } | undefined = openRecord(r);
    for (;;) {
      if (next?.leaf) done = next.leaf;
      else if (next?.frame) stack.push(next.frame);
      // Deliver a finished node to its parent, or advance the parent's list.
      for (;;) {
        const top = stack[stack.length - 1];
        if (done) {
          if (!top) {
            if (!r.done) throw new NativeScriptError('Script has trailing bytes after the script');
            return done;
          }
          top.children.push(done);
          done = undefined;
        }
        const finished = top.remaining === undefined ? r.breakNext() : top.remaining === 0;
        if (finished) {
          stack.pop();
          if (top.indefiniteRecord) r.expectBreak('Native script');
          done = build(top);
          continue;
        }
        if (top.remaining !== undefined) top.remaining--;
        next = openRecord(r);
        break;
      }
    }
  });
}

/**
 * Computes the policy ID of a native script.
 *
 * The ID is the blake2b-224 hash of the byte `0x00` followed by the script
 * bytes exactly as supplied, with no re-encoding.
 *
 * @param bytes - The script CBOR, as bytes or a hex string.
 * @returns The 56-character lowercase hex policy ID.
 * @throws {@link NativeScriptError} when the input is a malformed hex string or is
 *   neither bytes nor a string.
 *
 * @example
 * ```ts
 * nativeScriptHash('8200581c4bdb4c5017cdcb50c001af21d2488ed2e741df55b252dd3ab2482050');
 * // '3668b628d7bd0cbdc4b7a60fe9bd327b56a1902e89fd01251a34c8be'
 * ```
 */
export function nativeScriptHash(bytes: Uint8Array | string): string {
  const buf = toBytes(bytes);
  return blake2bHex(Buffer.concat([Buffer.from([0]), buf]), undefined, 28);
}
