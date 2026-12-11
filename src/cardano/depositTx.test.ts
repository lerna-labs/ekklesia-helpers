import blake from 'blakejs';
import { describe, expect, it } from 'vitest';

import { BINDING_ID, SALT } from '../__fixtures__/depositTx.js';
import { depositFeeCap, depositMessageHash } from './depositTx.js';

describe('depositMessageHash', () => {
  it('hashes the UTF-8 identifier followed by the salt bytes', () => {
    const expected = Buffer.from(
      blake.blake2b(
        Buffer.concat([Buffer.from(BINDING_ID, 'utf8'), Buffer.from(SALT, 'hex')]),
        undefined,
        32,
      ),
    ).toString('hex');
    expect(depositMessageHash(BINDING_ID, SALT)).toBe(expected);
    expect(depositMessageHash(BINDING_ID, SALT.toUpperCase())).toBe(expected);
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
  });

  it('gives another hash for another salt', () => {
    expect(depositMessageHash(BINDING_ID, 'ab'.repeat(32))).not.toBe(
      depositMessageHash(BINDING_ID, SALT),
    );
  });

  it.each([['ab'], ['zz'.repeat(32)], ['']])('refuses the salt %j', (salt) => {
    expect(() => depositMessageHash(BINDING_ID, salt)).toThrow('Salt must be 32 bytes of hex');
  });
});

describe('depositFeeCap', () => {
  it('is the fee of a maximum-size transaction', () => {
    expect(depositFeeCap({ minFeeA: 44n, minFeeB: 155_381n, maxTxSize: 16_384 })).toBe(876_277n);
    expect(depositFeeCap({ minFeeA: 50n, minFeeB: 200_000n, maxTxSize: 20_000 })).toBe(1_200_000n);
  });

  it.each([
    ['a zero fee per byte', { minFeeA: 0n, minFeeB: 155_381n, maxTxSize: 16_384 }],
    ['a number fixed fee', { minFeeA: 44n, minFeeB: 155_381, maxTxSize: 16_384 }],
    ['a fractional size', { minFeeA: 44n, minFeeB: 155_381n, maxTxSize: 1.5 }],
    ['a zero size', { minFeeA: 44n, minFeeB: 155_381n, maxTxSize: 0 }],
    ['no parameters', null],
  ])('refuses %s', (_name, params) => {
    expect(() => depositFeeCap(params as never)).toThrow();
  });
});
