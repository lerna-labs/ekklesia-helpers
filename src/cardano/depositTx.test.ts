import { describe, expect, it } from 'vitest';

import { CODE, INSTANCE_ID, VOTE_ID } from '../__fixtures__/depositTx.js';
import { depositCode, depositFeeCap } from './depositTx.js';

describe('depositCode', () => {
  // Each expected value is `printf '%s' "<instance id><vote id>" | b2sum -l 256`.
  it('is blake2b-256 of the instance id then the vote id, as lowercase hex', () => {
    expect(depositCode(INSTANCE_ID, VOTE_ID)).toBe(CODE);
    expect(depositCode(INSTANCE_ID, '6650f1c2a9e4b1d2c3e4f5a7')).toBe(
      'e24077e48b3e857802b6d8cd2df41183ea215d7adc828b87185118be70133988',
    );
  });

  it('encodes the vote id as UTF-8', () => {
    expect(depositCode(INSTANCE_ID, 'voté-2027')).toBe(
      '98367f3d14197587306d0526d45bcace0d134b340449d29898470936f3ebdae9',
    );
  });

  it.each([
    ['an uppercase id', INSTANCE_ID.toUpperCase()],
    ['an id in braces', `{${INSTANCE_ID}}`],
    ['an id without hyphens', INSTANCE_ID.replaceAll('-', '')],
    ['an id with a group out of place', '3f2b8c1e7-a4d-4e9b-9c2f-5d6e7a8b9c0d'],
    ['an id one character short', INSTANCE_ID.slice(1)],
    ['an id with a trailing space', `${INSTANCE_ID} `],
    ['an empty id', ''],
    ['a non-string id', 42],
  ])('refuses %s', (_name, instanceId) => {
    expect(() => depositCode(instanceId as string, VOTE_ID)).toThrow(
      'instanceId must be a lowercase UUID in 8-4-4-4-12 form',
    );
  });

  it.each([
    ['an empty vote id', ''],
    ['a lone surrogate', 'vote-\ud800'],
    ['a non-string vote id', 7],
  ])('refuses %s', (_name, voteId) => {
    expect(() => depositCode(INSTANCE_ID, voteId as string)).toThrow(
      'voteId must be a non-empty, well-formed string',
    );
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
