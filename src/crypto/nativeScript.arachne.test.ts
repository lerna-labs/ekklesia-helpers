import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import {
  decodeNativeScript,
  evaluateNativeScript,
  nativeScriptHash,
  nativeScriptKeyHashes,
  type NativeScript,
} from './nativeScript.js';

interface Satisfaction {
  id: string;
  signers: string[];
  expected: boolean;
  validityStart?: number;
  validityEnd?: number;
}

interface VectorEntry {
  id: string;
  sourcePath: string;
  script: NativeScript;
  encoding: Record<'definite' | 'cardanoBinary', { cborHex: string; scriptHash: string }>;
  satisfaction: Satisfaction[];
}

interface ChainScript {
  sourcePath: string;
  scriptHash: string;
  cborHex: string;
  framings?: string[];
  keyHashes?: string[];
}

const fixture = JSON.parse(
  readFileSync(new URL('../__fixtures__/arachne-native-scripts.json', import.meta.url), 'utf8'),
) as { source: Record<string, string>; vectors: VectorEntry[]; chainScripts: ChainScript[] };

describe('Arachne conformance vectors', () => {
  it('records where the vectors came from', () => {
    expect(fixture.source.repository).toBe('https://github.com/Crypto2099/arachne');
    expect(fixture.source.commit).toBe('c120e1cae224a748aa44ca99e77ffe560ae071c9');
    expect(fixture.source.license).toBe('Apache-2.0');
    expect(fixture.vectors.every((v) => v.sourcePath === `vectors/${v.id}.json`)).toBe(true);
  });

  describe.each(fixture.vectors.map((v) => [v.id, v] as const))('%s', (_id, vector) => {
    it.each(['definite', 'cardanoBinary'] as const)(
      'decodes and hashes the %s encoding',
      (framing) => {
        const { cborHex, scriptHash } = vector.encoding[framing];
        expect(decodeNativeScript(cborHex)).toEqual(vector.script);
        expect(nativeScriptHash(cborHex)).toBe(scriptHash);
      },
    );

    it.each(vector.satisfaction.map((s) => [s.id, s] as const))(
      'satisfaction %s',
      (_sid, entry) => {
        const interval: { invalidBefore?: number; invalidHereafter?: number } = {};
        if (entry.validityStart !== undefined) interval.invalidBefore = entry.validityStart;
        if (entry.validityEnd !== undefined) interval.invalidHereafter = entry.validityEnd;
        expect(
          evaluateNativeScript(vector.script, entry.signers, { mode: 'strict', interval }),
        ).toBe(entry.expected);
      },
    );
  });

  describe('chain scripts the node accepted', () => {
    const byPrefix = (prefix: string): ChainScript =>
      fixture.chainScripts.find((c) => c.scriptHash.startsWith(prefix))!;

    it('decodes and hashes the script with a time lock', () => {
      const chain = byPrefix('036b3fb6');
      const decoded = decodeNativeScript(chain.cborHex);
      expect(nativeScriptHash(chain.cborHex)).toBe(chain.scriptHash);
      expect(nativeScriptKeyHashes(decoded)).toEqual(chain.keyHashes);
      expect(decoded).toMatchObject({
        type: 'all',
        scripts: [{ type: 'sig' }, { type: 'after', slot: 133000000 }],
      });
    });

    it('decodes and hashes the script with a before lock at 2^64-1', () => {
      const chain = byPrefix('d66ed8e0');
      const decoded = decodeNativeScript(chain.cborHex);
      expect(nativeScriptHash(chain.cborHex)).toBe(chain.scriptHash);
      expect(decoded).toMatchObject({
        type: 'all',
        scripts: [{ type: 'sig' }, { type: 'before', slot: 2n ** 64n - 1n }],
      });
    });

    it('decodes both framings of the 24-key any script to the same script', () => {
      const definite = byPrefix('b7e9fae9');
      const indefinite = byPrefix('cca7321c');
      expect(definite.framings).toEqual(['definite']);
      expect(indefinite.framings).toEqual(['cardanoBinary']);
      const a = decodeNativeScript(definite.cborHex);
      expect(decodeNativeScript(indefinite.cborHex)).toEqual(a);
      expect(nativeScriptHash(definite.cborHex)).toBe(definite.scriptHash);
      expect(nativeScriptHash(indefinite.cborHex)).toBe(indefinite.scriptHash);
      expect(definite.scriptHash).not.toBe(indefinite.scriptHash);
      expect([...nativeScriptKeyHashes(a)].sort()).toEqual([...definite.keyHashes!].sort());
      expect(nativeScriptKeyHashes(a)).toHaveLength(24);
    });
  });
});
