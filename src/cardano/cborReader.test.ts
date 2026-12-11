import cbor from 'cbor';
import { describe, expect, it } from 'vitest';

import { CborError, readCbor, setItems, uintKeyedMap } from './cborReader.js';

function read(hex: string): ReturnType<typeof readCbor> {
  return readCbor(Buffer.from(hex, 'hex'));
}

describe('readCbor', () => {
  it('reads every major type with its byte span', () => {
    const value = new Map<unknown, unknown>([
      [0, 1],
      [1, -500],
      [2, Buffer.from('abcd', 'hex')],
      [3, 'hé'],
      [4, [true, false, null, undefined]],
      [5, new cbor.Tagged(258, [2 ** 40])],
    ]);
    const bytes = cbor.encode(value);
    const node = readCbor(bytes);
    expect(node).toMatchObject({ kind: 'map', start: 0, end: bytes.length });
    const map = uintKeyedMap(node);
    expect(map?.get(0)).toMatchObject({ kind: 'uint', value: 1n });
    expect(map?.get(1)).toMatchObject({ kind: 'nint', value: -500n });
    expect(map?.get(2)).toMatchObject({ kind: 'bytes', value: Buffer.from('abcd', 'hex') });
    expect(map?.get(3)).toMatchObject({ kind: 'text', value: 'hé' });
    expect(map?.get(4)).toMatchObject({
      kind: 'array',
      items: [
        { kind: 'simple', value: true },
        { kind: 'simple', value: false },
        { kind: 'simple', value: null },
        { kind: 'simple', value: undefined },
      ],
    });
    const set = map?.get(5);
    expect(set && setItems(set)).toMatchObject([{ kind: 'uint', value: 2n ** 40n }]);
  });

  it('reads 64-bit integers exactly', () => {
    expect(read('1bffffffffffffffff')).toMatchObject({ value: 2n ** 64n - 1n });
  });

  it('reads indefinite-length arrays, maps and strings', () => {
    expect(read('9f0102ff')).toMatchObject({
      kind: 'array',
      items: [{ value: 1n }, { value: 2n }],
    });
    expect(read('bf0001ff')).toMatchObject({
      kind: 'map',
      entries: [[{ value: 0n }, { value: 1n }]],
    });
    expect(read('5f41ab41cdff')).toMatchObject({
      kind: 'bytes',
      value: Buffer.from('abcd', 'hex'),
    });
    expect(read('7f61616162ff')).toMatchObject({ kind: 'text', value: 'ab' });
  });

  it('reads simple values and floats without failing', () => {
    expect(read('f820')).toMatchObject({ kind: 'simple', value: 32 });
    expect(read('f93c00')).toMatchObject({ kind: 'simple' });
  });

  it.each([
    ['empty input', ''],
    ['a truncated head', '19ff'],
    ['a declared length past the end', '5820ab'],
    ['trailing bytes', '0000'],
    ['a stray break', 'ff'],
    ['reserved additional information', '1c'],
    ['an unterminated indefinite array', '9f01'],
    ['an unterminated indefinite map', 'bf0001'],
    ['an unterminated indefinite string', '5f41ab'],
    ['a mixed chunk in an indefinite string', '5f61aaff'],
    ['invalid UTF-8', '62c328'],
    ['nesting past the limit', '81'.repeat(70) + '00'],
  ])('refuses %s', (_name, hex) => {
    expect(() => read(hex)).toThrow(CborError);
  });
});

describe('setItems and uintKeyedMap', () => {
  it('accepts an array or a tag-258 array and nothing else', () => {
    expect(setItems(read('820102'))).toHaveLength(2);
    expect(setItems(read('d90102820102'))).toHaveLength(2);
    expect(setItems(read('d9010301'))).toBeNull();
    expect(setItems(read('01'))).toBeNull();
  });

  it('refuses duplicate, non-integer or out-of-range keys', () => {
    expect(uintKeyedMap(read('a200010002'))).toBeNull();
    expect(uintKeyedMap(read('a1616101'))).toBeNull();
    expect(uintKeyedMap(read('a11a0001000001'))).toBeNull();
    expect(uintKeyedMap(read('01'))).toBeNull();
  });
});
