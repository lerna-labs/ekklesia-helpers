/**
 * A small strict CBOR reader that keeps the byte span of every item.
 *
 * Transaction checks need the exact bytes a value was encoded as: the body
 * hash, the auxiliary data hash and each output's minimum ada are all computed
 * over the bytes as written, never over a re-encoding. Integers are read as
 * `bigint` so no amount loses precision.
 *
 * Internal to the package.
 *
 * @module cardano/cborReader
 */

/** A decoded CBOR item and the half-open byte range `[start, end)` it occupies. */
export type CborNode =
  | { kind: 'uint'; value: bigint; start: number; end: number }
  | { kind: 'nint'; value: bigint; start: number; end: number }
  | { kind: 'bytes'; value: Buffer; start: number; end: number }
  | { kind: 'text'; value: string; start: number; end: number }
  | { kind: 'array'; items: CborNode[]; start: number; end: number }
  | { kind: 'map'; entries: [CborNode, CborNode][]; start: number; end: number }
  | { kind: 'tag'; tag: bigint; item: CborNode; start: number; end: number }
  | { kind: 'simple'; value: boolean | null | undefined | number; start: number; end: number };

/** Thrown when bytes are not well-formed CBOR. */
export class CborError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CborError';
  }
}

/** Nesting deeper than this is refused rather than risking the call stack. */
const MAX_DEPTH = 64;

const utf8 = new TextDecoder('utf-8', { fatal: true });

interface Head {
  major: number;
  /** The argument, or `null` for an indefinite length. */
  arg: bigint | null;
  info: number;
  next: number;
}

function readHead(buf: Buffer, offset: number): Head {
  if (offset >= buf.length) throw new CborError('Unexpected end of input');
  const initial = buf[offset];
  const major = initial >> 5;
  const info = initial & 0x1f;
  if (info < 24) return { major, arg: BigInt(info), info, next: offset + 1 };
  const widths: Record<number, number> = { 24: 1, 25: 2, 26: 4, 27: 8 };
  const width = widths[info];
  if (width !== undefined) {
    if (offset + 1 + width > buf.length) throw new CborError('Unexpected end of input');
    let arg = 0n;
    for (let i = 0; i < width; i++) arg = (arg << 8n) | BigInt(buf[offset + 1 + i]);
    return { major, arg, info, next: offset + 1 + width };
  }
  if (info === 31 && major >= 2 && major <= 5) return { major, arg: null, info, next: offset + 1 };
  if (info === 31 && major === 7) throw new CborError('Unexpected break');
  throw new CborError(`Reserved additional information ${info}`);
}

function lengthOf(arg: bigint, buf: Buffer, offset: number): number {
  if (arg > BigInt(buf.length - offset)) throw new CborError('Declared length exceeds input');
  return Number(arg);
}

function readChunks(buf: Buffer, head: Head, depth: number): { bytes: Buffer; end: number } {
  if (head.arg !== null) {
    const length = lengthOf(head.arg, buf, head.next);
    return { bytes: buf.subarray(head.next, head.next + length), end: head.next + length };
  }
  const chunks: Buffer[] = [];
  let offset = head.next;
  while (true) {
    if (offset >= buf.length) throw new CborError('Unexpected end of input');
    if (buf[offset] === 0xff) return { bytes: Buffer.concat(chunks), end: offset + 1 };
    const chunk = readHead(buf, offset);
    if (chunk.major !== head.major || chunk.arg === null) {
      throw new CborError('Invalid chunk in indefinite-length string');
    }
    const part = readChunks(buf, chunk, depth + 1);
    chunks.push(part.bytes);
    offset = part.end;
  }
}

function readItem(buf: Buffer, offset: number, depth: number): CborNode {
  if (depth > MAX_DEPTH) throw new CborError('Nesting too deep');
  const head = readHead(buf, offset);
  const start = offset;
  switch (head.major) {
    case 0:
      return { kind: 'uint', value: head.arg as bigint, start, end: head.next };
    case 1:
      return { kind: 'nint', value: -1n - (head.arg as bigint), start, end: head.next };
    case 2: {
      const { bytes, end } = readChunks(buf, head, depth);
      return { kind: 'bytes', value: Buffer.from(bytes), start, end };
    }
    case 3: {
      const { bytes, end } = readChunks(buf, head, depth);
      let value: string;
      try {
        value = utf8.decode(bytes);
      } catch {
        throw new CborError('Text string is not valid UTF-8');
      }
      return { kind: 'text', value, start, end };
    }
    case 4: {
      const items: CborNode[] = [];
      let next = head.next;
      if (head.arg === null) {
        while (buf[next] !== 0xff) {
          if (next >= buf.length) throw new CborError('Unexpected end of input');
          const item = readItem(buf, next, depth + 1);
          items.push(item);
          next = item.end;
        }
        next += 1;
      } else {
        const count = lengthOf(head.arg, buf, head.next);
        for (let i = 0; i < count; i++) {
          const item = readItem(buf, next, depth + 1);
          items.push(item);
          next = item.end;
        }
      }
      return { kind: 'array', items, start, end: next };
    }
    case 5: {
      const entries: [CborNode, CborNode][] = [];
      let next = head.next;
      const readEntry = (): void => {
        const key = readItem(buf, next, depth + 1);
        const value = readItem(buf, key.end, depth + 1);
        entries.push([key, value]);
        next = value.end;
      };
      if (head.arg === null) {
        while (buf[next] !== 0xff) {
          if (next >= buf.length) throw new CborError('Unexpected end of input');
          readEntry();
        }
        next += 1;
      } else {
        const count = lengthOf(head.arg, buf, head.next);
        for (let i = 0; i < count; i++) readEntry();
      }
      return { kind: 'map', entries, start, end: next };
    }
    case 6: {
      const item = readItem(buf, head.next, depth + 1);
      return { kind: 'tag', tag: head.arg as bigint, item, start, end: item.end };
    }
    default: {
      const arg = head.arg as bigint;
      if (head.info < 24 || head.info === 24) {
        const simple: Record<number, boolean | null | undefined> = {
          20: false,
          21: true,
          22: null,
          23: undefined,
        };
        const n = Number(arg);
        return { kind: 'simple', value: n in simple ? simple[n] : n, start, end: head.next };
      }
      // Half, single and double floats: never part of a transaction, kept only as a value.
      return { kind: 'simple', value: Number(arg), start, end: head.next };
    }
  }
}

/**
 * Reads one CBOR item that must span the whole input.
 *
 * @param buf - The encoded bytes.
 * @returns The decoded item with its byte spans.
 * @throws {@link CborError} if the bytes are malformed or carry trailing data.
 */
export function readCbor(buf: Buffer): CborNode {
  const node = readItem(buf, 0, 0);
  if (node.end !== buf.length) throw new CborError('Trailing bytes after the CBOR item');
  return node;
}

/** The items of an array, or of a tag-258 set wrapping one, else `null`. */
export function setItems(node: CborNode): CborNode[] | null {
  if (node.kind === 'array') return node.items;
  if (node.kind === 'tag' && node.tag === 258n && node.item.kind === 'array')
    return node.item.items;
  return null;
}

/**
 * Reads a map whose keys are unsigned integers, refusing duplicates.
 *
 * @returns The entries by key, or `null` if the node is not such a map.
 */
export function uintKeyedMap(node: CborNode): Map<number, CborNode> | null {
  if (node.kind !== 'map') return null;
  const out = new Map<number, CborNode>();
  for (const [key, value] of node.entries) {
    if (key.kind !== 'uint' || key.value > 0xffffn) return null;
    const k = Number(key.value);
    if (out.has(k)) return null;
    out.set(k, value);
  }
  return out;
}
