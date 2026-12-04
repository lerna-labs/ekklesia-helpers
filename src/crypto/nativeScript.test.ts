import { describe, it, expect } from 'vitest';
import {
  evaluateNativeScript,
  nativeScriptRequiresSignature,
  nativeScriptKeyHashes,
  decodeNativeScript,
  nativeScriptHash,
  NativeScriptError,
  type NativeScript,
} from './nativeScript.js';

const k = (n: number): string => n.toString(16).padStart(56, '0');
const [k1, k2, k3, k4] = [k(1), k(2), k(3), k(4)];
const sig = (keyHash: string): NativeScript => ({ type: 'sig', keyHash });
const all = (...scripts: NativeScript[]): NativeScript => ({ type: 'all', scripts });
const any = (...scripts: NativeScript[]): NativeScript => ({ type: 'any', scripts });
const atLeast = (required: number | bigint, ...scripts: NativeScript[]): NativeScript => ({
  type: 'atLeast',
  required,
  scripts,
});
const before = (slot: number | bigint): NativeScript => ({ type: 'before', slot });
const after = (slot: number | bigint): NativeScript => ({ type: 'after', slot });

describe('evaluateNativeScript', () => {
  it('treats sig as membership', () => {
    expect(evaluateNativeScript(sig(k1), [k1], { mode: 'cip88' })).toBe(true);
    expect(evaluateNativeScript(sig(k1), [k2], { mode: 'cip88' })).toBe(false);
  });

  it('does not demand every leaf of all [any, any]', () => {
    const script = all(any(sig(k1), sig(k2)), any(sig(k3), sig(k4)));
    expect(evaluateNativeScript(script, [k1, k3], { mode: 'cip88' })).toBe(true);
    expect(evaluateNativeScript(script, [k2, k4], { mode: 'cip88' })).toBe(true);
    expect(evaluateNativeScript(script, [k1, k2], { mode: 'cip88' })).toBe(false);
  });

  it('does not accept one key of any [all, sig]', () => {
    const script = any(all(sig(k1), sig(k2)), sig(k3));
    expect(evaluateNativeScript(script, [k1], { mode: 'cip88' })).toBe(false);
    expect(evaluateNativeScript(script, [k1, k2], { mode: 'cip88' })).toBe(true);
    expect(evaluateNativeScript(script, [k3], { mode: 'cip88' })).toBe(true);
  });

  it('evaluates three levels of nesting', () => {
    const script = all(any(all(sig(k1), sig(k2)), atLeast(2, sig(k3), sig(k4), sig(k1))), sig(k4));
    expect(evaluateNativeScript(script, [k1, k2, k4], { mode: 'cip88' })).toBe(true);
    expect(evaluateNativeScript(script, [k3, k1, k4], { mode: 'cip88' })).toBe(true);
    expect(evaluateNativeScript(script, [k1, k2], { mode: 'cip88' })).toBe(false);
    expect(evaluateNativeScript(script, [k3, k4], { mode: 'cip88' })).toBe(true);
    expect(evaluateNativeScript(script, [k1, k3], { mode: 'cip88' })).toBe(false);
    expect(evaluateNativeScript(script, [k4], { mode: 'cip88' })).toBe(false);
  });

  it('handles empty all and any', () => {
    expect(evaluateNativeScript(all(), [], { mode: 'cip88' })).toBe(true);
    expect(evaluateNativeScript(any(), [k1], { mode: 'cip88' })).toBe(false);
  });

  describe('atLeast', () => {
    const three = [sig(k1), sig(k2), sig(k3)];
    it('holds vacuously for zero, even with no children', () => {
      expect(evaluateNativeScript(atLeast(0, ...three), [], { mode: 'cip88' })).toBe(true);
      expect(evaluateNativeScript(atLeast(0), [], { mode: 'cip88' })).toBe(true);
    });
    it('needs every child when n equals the child count', () => {
      expect(evaluateNativeScript(atLeast(3, ...three), [k1, k2, k3], { mode: 'cip88' })).toBe(
        true,
      );
      expect(evaluateNativeScript(atLeast(3, ...three), [k1, k2], { mode: 'cip88' })).toBe(false);
    });
    it('is unsatisfiable when n exceeds the child count', () => {
      expect(evaluateNativeScript(atLeast(4, ...three), [k1, k2, k3], { mode: 'cip88' })).toBe(
        false,
      );
    });
    it('holds for a negative n, as in the ledger', () => {
      expect(evaluateNativeScript(atLeast(-1, ...three), [], { mode: 'cip88' })).toBe(true);
      expect(evaluateNativeScript(atLeast(-5), [], { mode: 'cip88' })).toBe(true);
    });
    it('counts a satisfied nested child once', () => {
      expect(
        evaluateNativeScript(atLeast(2, any(sig(k1), sig(k2)), sig(k3)), [k1, k2], {
          mode: 'cip88',
        }),
      ).toBe(false);
    });
  });

  it('ignores duplicate and mixed-case signer hashes', () => {
    const upper = 'ABCDEF'.repeat(9) + 'AB';
    const script = all(sig(upper.toLowerCase()), sig(k1));
    expect(evaluateNativeScript(script, [upper, k1.toUpperCase(), k1], { mode: 'cip88' })).toBe(
      true,
    );
    expect(
      evaluateNativeScript(atLeast(2, sig(k1), sig(k2)), [k1, k1.toUpperCase()], { mode: 'cip88' }),
    ).toBe(false);
    expect(
      evaluateNativeScript(sig(upper), new Set([upper.toLowerCase()]), { mode: 'cip88' }),
    ).toBe(true);
  });

  describe('time locks', () => {
    it('counts every before and after as satisfied by default', () => {
      expect(evaluateNativeScript(before(0), [], { mode: 'cip88' })).toBe(true);
      expect(evaluateNativeScript(after(2n ** 64n - 1n), [], { mode: 'cip88' })).toBe(true);
      expect(evaluateNativeScript(all(sig(k1), before(5)), [], { mode: 'cip88' })).toBe(false);
      expect(evaluateNativeScript(all(sig(k1), before(5)), [k1], { mode: 'cip88' })).toBe(true);
    });

    it('evaluates after X as X <= slot', () => {
      expect(evaluateNativeScript(after(100), [], { mode: 'strict', slot: 99 })).toBe(false);
      expect(evaluateNativeScript(after(100), [], { mode: 'strict', slot: 100 })).toBe(true);
      expect(evaluateNativeScript(after(100), [], { mode: 'strict', slot: 101 })).toBe(true);
    });

    it('evaluates before X as slot < X', () => {
      expect(evaluateNativeScript(before(100), [], { mode: 'strict', slot: 98 })).toBe(true);
      expect(evaluateNativeScript(before(100), [], { mode: 'strict', slot: 99 })).toBe(true);
      expect(evaluateNativeScript(before(100), [], { mode: 'strict', slot: 100 })).toBe(false);
      expect(evaluateNativeScript(before(0), [], { mode: 'strict', slot: 0 })).toBe(false);
    });

    it('combines signatures and a window', () => {
      const script = all(sig(k1), after(10), before(20));
      expect(evaluateNativeScript(script, [k1], { mode: 'strict', slot: 9 })).toBe(false);
      expect(evaluateNativeScript(script, [k1], { mode: 'strict', slot: 10 })).toBe(true);
      expect(evaluateNativeScript(script, [k1], { mode: 'strict', slot: 19 })).toBe(true);
      expect(evaluateNativeScript(script, [k1], { mode: 'strict', slot: 20 })).toBe(false);
      expect(evaluateNativeScript(script, [], { mode: 'strict', slot: 15 })).toBe(false);
    });

    it('compares slots beyond 2^53 exactly', () => {
      const big = 2n ** 53n + 1n;
      expect(evaluateNativeScript(after(big), [], { mode: 'strict', slot: 2n ** 53n })).toBe(false);
      expect(evaluateNativeScript(after(big), [], { mode: 'strict', slot: big })).toBe(true);
      expect(evaluateNativeScript(before(big), [], { mode: 'strict', slot: 2n ** 53n })).toBe(true);
      expect(evaluateNativeScript(before(big), [], { mode: 'strict', slot: big })).toBe(false);
      expect(
        evaluateNativeScript(before(2n ** 64n - 1n), [], { mode: 'strict', slot: 2n ** 64n - 1n }),
      ).toBe(false);
    });
  });

  describe('malformed input', () => {
    const bad = (
      script: unknown,
      signers: unknown = [],
      options: unknown = { mode: 'cip88' },
    ): void => {
      expect(() =>
        evaluateNativeScript(script as NativeScript, signers as string[], options as never),
      ).toThrow(NativeScriptError);
    };
    it('rejects an unknown type, a non-object and a missing type', () => {
      bad({ type: 'nope' });
      bad(null);
      bad('sig');
      bad([]);
      bad({});
    });
    it('rejects a missing or non-array scripts', () => {
      bad({ type: 'all' });
      bad({ type: 'any', scripts: {} });
      bad({ type: 'atLeast', required: 1 });
    });
    it('rejects a bad required', () => {
      bad({ type: 'atLeast', required: '1', scripts: [] });
      bad({ type: 'atLeast', required: 1.5, scripts: [] });
      bad({ type: 'atLeast', required: undefined, scripts: [] });
      bad({ type: 'atLeast', required: 2n ** 63n, scripts: [] });
      bad({ type: 'atLeast', required: 2 ** 60, scripts: [] });
    });
    it('rejects a bad script slot', () => {
      bad({ type: 'before', slot: '5' });
      bad({ type: 'after', slot: 1.5 });
      bad({ type: 'after', slot: -1 });
      bad({ type: 'before', slot: 2n ** 64n });
    });
    it('rejects a bad key hash', () => {
      bad({ type: 'sig', keyHash: 'abc' });
      bad({ type: 'sig', keyHash: 'g'.repeat(56) });
      bad({ type: 'sig', keyHash: k1 + '00' });
      bad({ type: 'sig' });
    });
    it('rejects malformed input in a branch that would not be evaluated', () => {
      bad(any(sig(k1), { type: 'bogus' } as never), [k1]);
    });
    it('rejects bad signers', () => {
      bad(sig(k1), ['nothex']);
      bad(sig(k1), 'abc');
      bad(sig(k1), null);
    });
    it('rejects a bad slot option', () => {
      bad(sig(k1), [], { mode: 'strict', slot: 1.5 });
      bad(sig(k1), [], { mode: 'strict', slot: -1 });
      bad(sig(k1), [], { mode: 'strict', slot: '1' });
      bad(sig(k1), [], { mode: 'strict', slot: 2n ** 64n });
      bad(sig(k1), [], { mode: 'strict', slot: 2 ** 60 });
      bad(sig(k1), [], { mode: 'strict' });
    });
    it('rejects missing, non-object and unknown options', () => {
      expect(() => evaluateNativeScript(sig(k1), [], undefined as never)).toThrow(
        NativeScriptError,
      );
      bad(sig(k1), [], null);
      bad(sig(k1), [], 'cip88');
      bad(sig(k1), [], {});
      bad(sig(k1), [], { slot: 5 });
      bad(sig(k1), [], { mode: 'lenient' });
      expect(() =>
        (nativeScriptRequiresSignature as (s: NativeScript) => boolean)(sig(k1)),
      ).toThrow(NativeScriptError);
    });
  });
});

describe('time-lock modes', () => {
  const strict = (slot: number): { mode: 'strict'; slot: number } => ({ mode: 'strict', slot });
  it('cip88 counts every lock as satisfied and takes no slot', () => {
    expect(evaluateNativeScript(all(before(5), after(50)), [], { mode: 'cip88' })).toBe(true);
    const withSlot = { mode: 'cip88', slot: 1000 } as never;
    expect(() => evaluateNativeScript(before(5), [], withSlot)).toThrow(/Unexpected key slot/);
  });
  it('strict evaluates the locks against the slot', () => {
    expect(evaluateNativeScript(all(before(5), after(2)), [], strict(3))).toBe(true);
    expect(evaluateNativeScript(all(before(5), after(2)), [], strict(5))).toBe(false);
    expect(evaluateNativeScript(all(before(5), after(2)), [], strict(1))).toBe(false);
  });
  it('the guard differs by mode', () => {
    const script = any(sig(k1), before(10));
    expect(nativeScriptRequiresSignature(script, { mode: 'cip88' })).toBe(false);
    expect(nativeScriptRequiresSignature(script, strict(9))).toBe(false);
    expect(nativeScriptRequiresSignature(script, strict(10))).toBe(true);
    expect(nativeScriptRequiresSignature(script, strict(11))).toBe(true);
    const late = any(sig(k1), after(10));
    expect(nativeScriptRequiresSignature(late, strict(9))).toBe(true);
    expect(nativeScriptRequiresSignature(late, strict(10))).toBe(false);
  });
});

describe('deeply nested scripts', () => {
  const DEPTH = 100_000;
  const deepJson = (leaf: NativeScript): NativeScript => {
    let node = leaf;
    for (let i = 0; i < DEPTH; i++) node = { type: 'all', scripts: [node] };
    return node;
  };
  const opts = { mode: 'cip88' } as const;

  it('evaluates JSON nested 100,000 levels the same way every time', () => {
    const node = deepJson(sig(k1));
    for (let run = 0; run < 2; run++) {
      expect(evaluateNativeScript(node, [k1], opts)).toBe(true);
      expect(evaluateNativeScript(node, [k2], opts)).toBe(false);
      expect(nativeScriptRequiresSignature(node, opts)).toBe(true);
      expect(nativeScriptKeyHashes(node)).toEqual([k1]);
    }
  });

  it('reports a malformed leaf at depth as a NativeScriptError', () => {
    const node = deepJson({ type: 'sig', keyHash: 'nothex' });
    expect(() => evaluateNativeScript(node, [k1], opts)).toThrow(/keyHash must be 56 hex/);
  });

  it('decodes CBOR nested 100,000 levels and evaluates it the same way every time', () => {
    // Each level is 82 01 81, which opens all [ [ ... ]. The leaf is sig k1 and
    // each level is closed by nothing, because the lists hold exactly one item.
    const parts: number[] = [];
    for (let i = 0; i < DEPTH; i++) parts.push(0x82, 0x01, 0x81);
    parts.push(0x82, 0x00, 0x58, 0x1c, ...Buffer.from(k1, 'hex'));
    const bytes = Buffer.from(parts);
    for (let run = 0; run < 2; run++) {
      const decoded = decodeNativeScript(bytes);
      expect(evaluateNativeScript(decoded, [k1], opts)).toBe(true);
      expect(evaluateNativeScript(decoded, [k2], opts)).toBe(false);
      expect(nativeScriptKeyHashes(decoded)).toEqual([k1]);
    }
    expect(nativeScriptHash(bytes)).toHaveLength(56);
  });

  it('decodes the deep CBOR with indefinite lists too', () => {
    const parts: number[] = [];
    for (let i = 0; i < DEPTH; i++) parts.push(0x9f, 0x01, 0x9f);
    parts.push(0x82, 0x00, 0x58, 0x1c, ...Buffer.from(k1, 'hex'));
    for (let i = 0; i < DEPTH; i++) parts.push(0xff, 0xff);
    const decoded = decodeNativeScript(Buffer.from(parts));
    expect(evaluateNativeScript(decoded, [k1], opts)).toBe(true);
  });

  it('still rejects a truncated deep script', () => {
    const parts: number[] = [];
    for (let i = 0; i < DEPTH; i++) parts.push(0x82, 0x01, 0x81);
    expect(() => decodeNativeScript(Buffer.from(parts))).toThrow(/truncated/);
  });
});

describe('nativeScriptRequiresSignature', () => {
  it('is true for ordinary scripts', () => {
    expect(nativeScriptRequiresSignature(sig(k1), { mode: 'cip88' })).toBe(true);
    expect(nativeScriptRequiresSignature(all(sig(k1), sig(k2)), { mode: 'cip88' })).toBe(true);
    expect(nativeScriptRequiresSignature(any(sig(k1), sig(k2)), { mode: 'cip88' })).toBe(true);
    expect(nativeScriptRequiresSignature(atLeast(1, sig(k1)), { mode: 'cip88' })).toBe(true);
    expect(nativeScriptRequiresSignature(all(sig(k1), before(5)), { mode: 'cip88' })).toBe(true);
  });
  it('is false for scripts that hold with no signer', () => {
    expect(nativeScriptRequiresSignature(any(sig(k1), before(5)), { mode: 'cip88' })).toBe(false);
    expect(nativeScriptRequiresSignature(atLeast(0, sig(k1)), { mode: 'cip88' })).toBe(false);
    expect(nativeScriptRequiresSignature(atLeast(-1, sig(k1)), { mode: 'cip88' })).toBe(false);
    expect(nativeScriptRequiresSignature(all(before(5)), { mode: 'cip88' })).toBe(false);
    expect(nativeScriptRequiresSignature(all(), { mode: 'cip88' })).toBe(false);
    expect(nativeScriptRequiresSignature(after(1), { mode: 'cip88' })).toBe(false);
  });
  it('honours the slot option', () => {
    expect(
      nativeScriptRequiresSignature(any(sig(k1), before(5)), { mode: 'strict', slot: 5 }),
    ).toBe(true);
    expect(
      nativeScriptRequiresSignature(any(sig(k1), before(5)), { mode: 'strict', slot: 4 }),
    ).toBe(false);
  });
  it('rejects malformed input', () => {
    expect(() => nativeScriptRequiresSignature({ type: 'x' } as never, { mode: 'cip88' })).toThrow(
      NativeScriptError,
    );
  });
});

describe('nativeScriptKeyHashes', () => {
  it('returns a bare sig root', () => {
    expect(nativeScriptKeyHashes(sig(k1))).toEqual([k1]);
  });
  it('deduplicates across depth, lowercases and keeps first-seen order', () => {
    const script = all(
      any(sig(k2), sig(k1)),
      atLeast(1, sig(k1.toUpperCase()), before(3)),
      sig(k3),
    );
    expect(nativeScriptKeyHashes(script)).toEqual([k2, k1, k3]);
  });
  it('returns nothing for a script without keys', () => {
    expect(nativeScriptKeyHashes(all(before(1)))).toEqual([]);
  });
  it('rejects malformed input', () => {
    expect(() => nativeScriptKeyHashes({ type: 'sig', keyHash: 'x' })).toThrow(NativeScriptError);
  });
});

const hex28 = (n: number): string => n.toString(16).padStart(56, '0');

describe('decodeNativeScript', () => {
  it('decodes the CIP-88 example scope script and hashes it to the policy ID', () => {
    const hex = '8200581c4bdb4c5017cdcb50c001af21d2488ed2e741df55b252dd3ab2482050';
    expect(decodeNativeScript(hex)).toEqual({
      type: 'sig',
      keyHash: '4bdb4c5017cdcb50c001af21d2488ed2e741df55b252dd3ab2482050',
    });
    expect(nativeScriptHash(hex)).toBe('3668b628d7bd0cbdc4b7a60fe9bd327b56a1902e89fd01251a34c8be');
    expect(nativeScriptHash(Buffer.from(hex, 'hex'))).toBe(nativeScriptHash(hex.toUpperCase()));
  });

  describe('registration corpus', () => {
    const vectors: Array<[string, string, NativeScript]> = [
      [
        '3668b628d7bd0cbdc4b7a60fe9bd327b56a1902e89fd01251a34c8be',
        '8200581c4bdb4c5017cdcb50c001af21d2488ed2e741df55b252dd3ab2482050',
        { type: 'sig', keyHash: '4bdb4c5017cdcb50c001af21d2488ed2e741df55b252dd3ab2482050' },
      ],
      [
        '7e45118272daec25d07395db991611d723bece256191d1926bb612f5',
        '82018282051a0827ec088200581c8ae84b00460156f842f7353902bf5743fca2a96ca32a158c7309f679',
        {
          type: 'all',
          scripts: [
            { slot: 136834056, type: 'before' },
            { type: 'sig', keyHash: '8ae84b00460156f842f7353902bf5743fca2a96ca32a158c7309f679' },
          ],
        },
      ],
      [
        '917a4b3ad60aa6e38b972d6c46c3583989f649480b89050b04ea293c',
        '8200581c0c68e94c1a89ea1f50aa36a6c234d91c094f91ed686adc91c361b07d',
        { type: 'sig', keyHash: '0c68e94c1a89ea1f50aa36a6c234d91c094f91ed686adc91c361b07d' },
      ],
      [
        'd894897411707efa755a76deb66d26dfd50593f2e70863e1661e98a0',
        '8200581c80a4556844b0f9228c8b40fb1bffe0eb743e68aec9f05dbe4be8e43d',
        { type: 'sig', keyHash: '80a4556844b0f9228c8b40fb1bffe0eb743e68aec9f05dbe4be8e43d' },
      ],
      [
        '1eebe14ad66e0580d80546875a50c2114b6ed4bed98c61a22da53db6',
        '8201828200581ccccd167425e00b0c96f6661c7add517f38426bc3fc9ef0612a3c84cc82051a0e09bac6',
        {
          type: 'all',
          scripts: [
            { type: 'sig', keyHash: 'cccd167425e00b0c96f6661c7add517f38426bc3fc9ef0612a3c84cc' },
            { slot: 235518662, type: 'before' },
          ],
        },
      ],
    ];
    it.each(vectors)('policy %s decodes and hashes', (policy, hex, json) => {
      expect(decodeNativeScript(hex)).toEqual(json);
      expect(nativeScriptHash(hex)).toBe(policy);
    });
  });

  it('decodes every tag, mapping 4 to after and 5 to before', () => {
    const kh = `581c${hex28(7)}`;
    // atLeast 2 of [sig, any [], after 4, before 5]
    const encoded = `83030284` + `8200${kh}` + `8202` + `80` + `820404` + `820505`;
    expect(decodeNativeScript(encoded)).toEqual({
      type: 'atLeast',
      required: 2,
      scripts: [
        { type: 'sig', keyHash: hex28(7) },
        { type: 'any', scripts: [] },
        { type: 'after', slot: 4 },
        { type: 'before', slot: 5 },
      ],
    });
  });

  it('keeps a slot above 2^53 as a bigint and compares it exactly', () => {
    const decoded = decodeNativeScript('82051b0020000000000001') as {
      type: 'before';
      slot: unknown;
    };
    expect(decoded).toEqual({ type: 'before', slot: 2n ** 53n + 1n });
    expect(typeof decoded.slot).toBe('bigint');
    expect(
      evaluateNativeScript(decoded as NativeScript, [], { mode: 'strict', slot: 2n ** 53n }),
    ).toBe(true);
    expect(
      evaluateNativeScript(decoded as NativeScript, [], { mode: 'strict', slot: 2n ** 53n + 1n }),
    ).toBe(false);
  });

  it('decodes the largest uint64 slot and a negative int64 required', () => {
    expect(decodeNativeScript('82041bffffffffffffffff')).toEqual({
      type: 'after',
      slot: 2n ** 64n - 1n,
    });
    expect(decodeNativeScript('83033b7fffffffffffffff80')).toEqual({
      type: 'atLeast',
      required: -(2n ** 63n),
      scripts: [],
    });
    expect(decodeNativeScript('83032080')).toEqual({
      type: 'atLeast',
      required: -1,
      scripts: [],
    });
  });

  it('rejects trailing bytes, empty input and truncated input', () => {
    const ok = `8200581c${hex28(1)}`;
    expect(() => decodeNativeScript(ok + '00')).toThrow(/trailing/);
    expect(() => decodeNativeScript(ok + ok)).toThrow(NativeScriptError);
    expect(() => decodeNativeScript('')).toThrow(/empty/);
    expect(() => decodeNativeScript(ok.slice(0, -2))).toThrow(NativeScriptError);
  });

  it('rejects an unknown tag', () => {
    expect(() => decodeNativeScript('820600')).toThrow(/Unknown native script tag/);
    expect(() => decodeNativeScript('8206' + '80')).toThrow(/Unknown native script tag/);
  });

  it('rejects a key hash that is not 28 bytes', () => {
    expect(() => decodeNativeScript(`8200581b${hex28(1).slice(2)}`)).toThrow(/28 bytes/);
    expect(() => decodeNativeScript(`8200581d${hex28(1)}00`)).toThrow(/28 bytes/);
    expect(() => decodeNativeScript('820000')).toThrow(/byte string/);
  });

  it('rejects wrong arity and wrong field types', () => {
    expect(() => decodeNativeScript(`8300581c${hex28(1)}00`)).toThrow(/needs 1 fields/);
    expect(() => decodeNativeScript('8203' + '80')).toThrow(/needs 2 fields/);
    expect(() => decodeNativeScript('8201' + '00')).toThrow(/not a CBOR array/);
    expect(() => decodeNativeScript('83036161' + '80')).toThrow(/not an integer/);
    expect(() => decodeNativeScript('820461' + '61')).toThrow(/Slot is not an unsigned integer/);
    expect(() => decodeNativeScript('80')).toThrow(/truncated/);
    expect(() => decodeNativeScript('00')).toThrow(/array/);
    expect(() => decodeNativeScript('8205' + '20')).toThrow(/Slot/);
    expect(() => decodeNativeScript('8205' + '3b0000000000000001')).toThrow(/Slot/);
  });

  it('rejects out-of-range integers', () => {
    expect(() => decodeNativeScript('8303' + '1b8000000000000000' + '80')).toThrow(/Required/);
    expect(() => decodeNativeScript('8303' + '3b8000000000000000' + '80')).toThrow(/Required/);
    expect(() => decodeNativeScript('8205' + 'c249010000000000000000')).toThrow(NativeScriptError);
  });

  it('rejects invalid hex and non-byte input', () => {
    expect(() => decodeNativeScript('8')).toThrow(/hex/);
    expect(() => decodeNativeScript('zz')).toThrow(/hex/);
    expect(() => decodeNativeScript(5 as never)).toThrow(NativeScriptError);
    expect(() => decodeNativeScript('ff')).toThrow(NativeScriptError);
  });

  it('decodes from a Uint8Array view', () => {
    const bytes = Uint8Array.from(Buffer.from(`8200581c${hex28(9)}`, 'hex'));
    expect(decodeNativeScript(bytes)).toEqual({ type: 'sig', keyHash: hex28(9) });
  });
});

describe('nativeScriptHash', () => {
  it('hashes the exact bytes with a 0x00 prefix', () => {
    // A script with an indefinite-length array hashes differently from its definite re-encoding.
    const definite = '820180';
    const indefinite = '82019fff';
    expect(nativeScriptHash(indefinite)).not.toBe(nativeScriptHash(definite));
    expect(nativeScriptHash(indefinite)).toHaveLength(56);
  });
  it('rejects malformed hex', () => {
    expect(() => nativeScriptHash('abc')).toThrow(NativeScriptError);
  });
});

describe('decodeNativeScript conformance with the ledger decoder', () => {
  const key = `581c${hex28(5)}`;
  const sigJson = { type: 'sig', keyHash: hex28(5) };

  it.each([
    ['indefinite record', `9f00${key}ff`, sigJson],
    [
      'indefinite child list',
      `820 19f 8200${key} ff`.replace(/ /g, ''),
      { type: 'all', scripts: [sigJson] },
    ],
    ['indefinite record and list', `9f019f8200${key}ffff`, { type: 'all', scripts: [sigJson] }],
    ['non-minimal tag', `821800${key}`, sigJson],
    ['non-minimal slot width', '82051a00000005', { type: 'before', slot: 5 }],
    ['non-minimal slot, 8 bytes', '82041b0000000000000007', { type: 'after', slot: 7 }],
    ['non-minimal required', '830319000280', { type: 'atLeast', required: 2, scripts: [] }],
    [
      'non-minimal negative required',
      '83033800' + '80',
      { type: 'atLeast', required: -1, scripts: [] },
    ],
    ['non-minimal byte string length', `82005900${'1c'}${hex28(5)}`, sigJson],
    ['non-minimal array length', '8201980' + '0', { type: 'all', scripts: [] }],
  ] as Array<[string, string, unknown]>)('accepts %s', (_name, hex, expected) => {
    expect(decodeNativeScript(hex)).toEqual(expected);
  });

  it.each([
    ['bignum slot', '8205c24105'],
    ['half float slot', '8205f94400'],
    ['double float slot', '8205fb4010000000000000'],
    ['float required', '8303f93c0080'],
    ['negative bignum required', '8303c3410080'],
    ['float 0.0 as tag', `82f90000${key}`],
    ['tagged array', `d90102820100`],
    ['tagged key hash', `8200c0${key}`],
    ['indefinite byte string key hash', `82005f581c${hex28(5)}ff`],
    ['text key hash', `820078 1c${'61'.repeat(28)}`.replace(' ', '')],
    ['map instead of array', 'a0'],
    ['tag above 5', '820600'],
    ['null', 'f6'],
    ['reserved header', '821c00'],
    ['indefinite record missing break', `9f00${key}`],
    ['indefinite record with excess item', `9f00${key}00ff`],
    ['definite record with excess item', `8300${key}00`],
  ])('rejects %s', (_name, hex) => {
    expect(() => decodeNativeScript(hex)).toThrow(NativeScriptError);
  });

  it('rejects a key hash whose byte-string header claims a huge length, naming the required length', () => {
    expect(() => decodeNativeScript('82005bffffffffffffffff')).toThrow(/exactly 28 bytes/);
  });

  it('rejects an array count larger than the input', () => {
    expect(() => decodeNativeScript('8201' + '9bffffffffffffffff')).toThrow(
      /length is out of range/,
    );
    expect(() => decodeNativeScript('8201' + '1a7fffffff'.replace('1a', '9a'))).toThrow(
      /truncated/,
    );
  });
});

describe('input shape hardening', () => {
  const opts = { mode: 'cip88' } as const;
  it('reads only own properties', () => {
    const inherited = Object.create({ type: 'sig', keyHash: k1 }) as NativeScript;
    expect(() => evaluateNativeScript(inherited, [k1], opts)).toThrow(/Unknown native script type/);
    const child = Object.create({ scripts: [sig(k1)] }) as { type: string };
    child.type = 'all';
    expect(() => evaluateNativeScript(child as NativeScript, [], opts)).toThrow(/scripts array/);
    expect(() => evaluateNativeScript(sig(k1), [k1], Object.create({ mode: 'cip88' }))).toThrow(
      /Unknown mode/,
    );
  });
  it('rejects sparse scripts arrays', () => {
    const sparse = { type: 'all', scripts: new Array(3) } as NativeScript;
    expect(() => evaluateNativeScript(sparse, [], opts)).toThrow(/empty slots/);
    const holey = [sig(k1), sig(k2), sig(k3)];
    delete holey[1];
    expect(() => nativeScriptKeyHashes({ type: 'any', scripts: holey })).toThrow(/empty slots/);
  });
  it('accepts any iterable of signer hashes', () => {
    const map = new Map([[k1, 1]]);
    expect(evaluateNativeScript(sig(k1), map.keys(), opts)).toBe(true);
    function* gen(): Generator<string> {
      yield k2;
    }
    expect(evaluateNativeScript(sig(k2), gen(), opts)).toBe(true);
    expect(() => evaluateNativeScript(sig(k1), k1 as never, opts)).toThrow(/iterable/);
  });
  it('says when a JSON number is not a safe integer', () => {
    expect(() => evaluateNativeScript(before(2 ** 60), [], opts)).toThrow(
      /not a safe integer.*bigint/,
    );
    expect(() => evaluateNativeScript(atLeast(2 ** 60), [], opts)).toThrow(
      /not a safe integer.*bigint/,
    );
    expect(() => evaluateNativeScript(before(1.5), [], opts)).toThrow(/must be an integer/);
  });
  it('rejects non-byte input to nativeScriptHash', () => {
    expect(() => nativeScriptHash(5 as never)).toThrow(NativeScriptError);
  });
});

describe('strict mode with a validity interval', () => {
  type Interval = { invalidBefore?: number | bigint; invalidHereafter?: number | bigint };
  const at = (interval: Interval): { mode: 'strict'; interval: Interval } => ({
    mode: 'strict',
    interval,
  });
  const holds = (script: NativeScript, interval: Interval): boolean =>
    evaluateNativeScript(script, [], at(interval));

  it('fails every time lock when the interval is unbounded', () => {
    expect(holds(after(0), {})).toBe(false);
    expect(holds(before(2n ** 64n - 1n), {})).toBe(false);
  });

  it('evaluates after X as X <= invalidBefore, and only when a start is present', () => {
    expect(holds(after(100), { invalidBefore: 99 })).toBe(false);
    expect(holds(after(100), { invalidBefore: 100 })).toBe(true);
    expect(holds(after(100), { invalidBefore: 101 })).toBe(true);
    expect(holds(after(100), { invalidHereafter: 1000 })).toBe(false);
    expect(holds(after(0), { invalidBefore: 0 })).toBe(true);
  });

  it('evaluates before X as invalidHereafter <= X, and only when an end is present', () => {
    expect(holds(before(100), { invalidHereafter: 99 })).toBe(true);
    expect(holds(before(100), { invalidHereafter: 100 })).toBe(true);
    expect(holds(before(100), { invalidHereafter: 101 })).toBe(false);
    expect(holds(before(100), { invalidBefore: 1 })).toBe(false);
  });

  it('evaluates an empty interval [s, s) as both bounds equal', () => {
    expect(holds(all(after(5), before(5)), { invalidBefore: 5, invalidHereafter: 5 })).toBe(true);
    expect(holds(all(after(5), before(4)), { invalidBefore: 5, invalidHereafter: 5 })).toBe(false);
  });

  it('evaluates an inverted interval by the same rule instead of rejecting it', () => {
    expect(holds(all(after(10), before(3)), { invalidBefore: 10, invalidHereafter: 3 })).toBe(true);
    expect(holds(after(11), { invalidBefore: 10, invalidHereafter: 3 })).toBe(false);
  });

  it('treats slot s as the interval [s, s + 1), including the largest slot', () => {
    const top = 2n ** 64n - 1n;
    const slotMode = { mode: 'strict', slot: top } as const;
    expect(evaluateNativeScript(after(top), [], slotMode)).toBe(true);
    expect(evaluateNativeScript(before(top), [], slotMode)).toBe(false);
    expect(evaluateNativeScript(before(top), [], { mode: 'strict', slot: top - 1n })).toBe(true);
    for (const s of [0, 7, 100]) {
      for (const lock of [before(7), after(7), before(0), after(100)]) {
        expect(evaluateNativeScript(lock, [], { mode: 'strict', slot: s })).toBe(
          holds(lock, { invalidBefore: s, invalidHereafter: BigInt(s) + 1n }),
        );
      }
    }
  });

  it('rejects an invalid interval and a slot together with one', () => {
    const bad = (options: unknown): void =>
      expect(() => evaluateNativeScript(sig(k1), [k1], options as never)).toThrow(
        NativeScriptError,
      );
    bad({ mode: 'strict', slot: 1, interval: {} });
    bad({ mode: 'strict', interval: null });
    bad({ mode: 'strict', interval: 5 });
    bad({ mode: 'strict', interval: { invalidBefore: -1 } });
    bad({ mode: 'strict', interval: { invalidBefore: 1.5 } });
    bad({ mode: 'strict', interval: { invalidHereafter: 2 ** 60 } });
    bad({ mode: 'strict', interval: { invalidHereafter: 2n ** 64n } });
    bad({ mode: 'strict', interval: { invalidBefore: '1' } });
  });

  it('drives the guard', () => {
    const script = any(sig(k1), before(10));
    expect(nativeScriptRequiresSignature(script, at({ invalidHereafter: 10 }))).toBe(false);
    expect(nativeScriptRequiresSignature(script, at({ invalidHereafter: 11 }))).toBe(true);
    expect(nativeScriptRequiresSignature(script, at({}))).toBe(true);
  });
});

describe('shared and cyclic script objects', () => {
  const opts = { mode: 'cip88' } as const;

  it('throws for a self-cycle', () => {
    const s = { type: 'all', scripts: [] as unknown[] };
    s.scripts.push(s);
    expect(() => evaluateNativeScript(s as NativeScript, [], opts)).toThrow(/cycle/);
    expect(() => nativeScriptKeyHashes(s as NativeScript)).toThrow(/cycle/);
  });

  it('throws for a two-object cycle', () => {
    const a = { type: 'all', scripts: [] as unknown[] };
    const b = { type: 'any', scripts: [a] };
    a.scripts.push(b);
    expect(() => nativeScriptRequiresSignature(a as NativeScript, opts)).toThrow(/cycle/);
  });

  it('parses a shared subtree once and gives the right verdict for 40 levels of all [s, s]', () => {
    let node: NativeScript = sig(k1);
    for (let i = 0; i < 40; i++) node = all(node, node);
    const started = Date.now();
    expect(evaluateNativeScript(node, [k1], opts)).toBe(true);
    expect(evaluateNativeScript(node, [k2], opts)).toBe(false);
    expect(nativeScriptKeyHashes(node)).toEqual([k1]);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('counts a shared child once per occurrence in a threshold', () => {
    const shared = sig(k1);
    expect(evaluateNativeScript(atLeast(2, shared, shared), [k1], opts)).toBe(true);
  });

  it('reads each script object only once', () => {
    let reads = 0;
    const flaky = {
      type: 'all',
      get scripts(): unknown[] {
        return ++reads === 1 ? [sig(k1)] : [];
      },
    };
    expect(evaluateNativeScript(flaky as unknown as NativeScript, [], opts)).toBe(false);
    expect(reads).toBe(1);
  });
});

describe('option shape and error type', () => {
  const lockOr = any(sig(k1), before(100));
  const rejects = (options: unknown, message: RegExp): void => {
    expect(() => evaluateNativeScript(lockOr, [], options as never)).toThrow(NativeScriptError);
    expect(() => evaluateNativeScript(lockOr, [], options as never)).toThrow(message);
    expect(() => nativeScriptRequiresSignature(lockOr, options as never)).toThrow(
      NativeScriptError,
    );
  };

  it('rejects an interval that is not a plain object', () => {
    for (const interval of [
      [0, 50],
      new Date(),
      Object(5),
      'x',
      Object.create({ invalidBefore: 1 }),
    ]) {
      rejects({ mode: 'strict', interval }, /plain object/);
    }
  });

  it('rejects an unknown or misspelled interval key', () => {
    rejects(
      { mode: 'strict', interval: { invalidHereAfter: 50 } },
      /Unexpected key invalidHereAfter/,
    );
    rejects({ mode: 'strict', interval: { start: 1, end: 2 } }, /Unexpected key start/);
    rejects({ mode: 'strict', interval: { [Symbol('x')]: 1 } }, /Unexpected key Symbol/);
  });

  it('rejects keys outside the mode on the options object', () => {
    rejects({ mode: 'cip88', slot: 1 }, /Unexpected key slot/);
    rejects({ mode: 'cip88', interval: {} }, /Unexpected key interval/);
    rejects({ mode: 'strict', slot: 1, extra: 1 }, /Unexpected key extra/);
    rejects({ mode: 'strict', slot: undefined, interval: {} }, /not both/);
  });

  it('accepts a null-prototype interval and treats an undefined bound as absent', () => {
    const interval = Object.assign(Object.create(null), { invalidHereafter: 50 });
    expect(evaluateNativeScript(before(100), [], { mode: 'strict', interval })).toBe(true);
    expect(
      evaluateNativeScript(before(100), [], {
        mode: 'strict',
        interval: { invalidBefore: undefined, invalidHereafter: 50 },
      }),
    ).toBe(true);
  });

  it('turns every options failure into a NativeScriptError', () => {
    const bad = [
      { mode: Object.create(null) },
      { mode: Symbol('x') },
      {
        get mode(): string {
          throw new RangeError('getter');
        },
      },
      {
        mode: 'strict',
        interval: {
          get invalidBefore(): number {
            throw new RangeError('getter');
          },
        },
      },
      new Proxy(
        {},
        {
          getOwnPropertyDescriptor(): never {
            throw new Error('trap');
          },
        },
      ),
    ];
    for (const options of bad) rejects(options, /./);
  });

  it('reads an interval bound once', () => {
    let reads = 0;
    const interval = {
      get invalidBefore(): number {
        return ++reads === 1 ? 200 : 0;
      },
    };
    expect(evaluateNativeScript(after(100), [], { mode: 'strict', interval })).toBe(true);
    expect(reads).toBe(1);
  });
});
