import blake from 'blakejs';
import { describe, expect, it } from 'vitest';

import { CborError } from './cborReader.js';
import {
  dummyWitnessSet,
  encodeVkeyWitnessSet,
  joinTransaction,
  ledgerMinFee,
  splitTransaction,
  transactionIdOf,
} from './txBytes.js';

describe('txBytes', () => {
  it('splits a transaction into the exact bytes of its parts and joins them back', () => {
    const tx = Buffer.from('84a10001a0f5a0', 'hex');
    const parts = splitTransaction(tx);
    expect(parts.body.toString('hex')).toBe('a10001');
    expect(parts.witnessSet.toString('hex')).toBe('a0');
    expect(parts.isValid).toBe(true);
    expect(parts.auxiliaryData?.toString('hex')).toBe('a0');
    expect(joinTransaction(parts.body, parts.witnessSet, parts.auxiliaryData).equals(tx)).toBe(
      true,
    );
    expect(splitTransaction(Buffer.from('84a0a0f4f6', 'hex'))).toMatchObject({
      isValid: false,
      auxiliaryData: null,
    });
  });

  it.each([
    ['three elements', '83a0a0f5'],
    ['a body that is not a map', '8480a0f5f6'],
    ['a witness set that is not a map', '84a080f5f6'],
    ['a flag that is not a boolean', '84a0a001f6'],
  ])('refuses a transaction with %s', (_name, hex) => {
    expect(() => splitTransaction(Buffer.from(hex, 'hex'))).toThrow(CborError);
  });

  it('encodes vkey witnesses as the ledger reads them, and an empty set as an empty map', () => {
    const w = { vkey: Buffer.alloc(32, 1), signature: Buffer.alloc(64, 2) };
    const set = encodeVkeyWitnessSet([w]);
    expect(set.toString('hex')).toBe(`a10081825820${'01'.repeat(32)}5840${'02'.repeat(64)}`);
    expect(encodeVkeyWitnessSet([]).toString('hex')).toBe('a0');
    expect(dummyWitnessSet(3)).toHaveLength(3 + 3 * 101);
  });

  it('prices the size the ledger counts, which leaves out the validity flag', () => {
    expect(ledgerMinFee(301, 44n, 155_381n)).toBe(44n * 300n + 155_381n);
  });

  it('identifies a transaction by the hash of its body bytes', () => {
    const bodyHash = Buffer.from(blake.blake2b(Buffer.from([0xa0]), undefined, 32)).toString('hex');
    expect(transactionIdOf('84a0a0f5f6')).toBe(bodyHash);
    expect(transactionIdOf('84a0a10080f5f6')).toBe(bodyHash);
    expect(() => transactionIdOf('zz')).toThrow(CborError);
  });
});
