import { describe, expect, it } from 'vitest';

import { timeToSlot } from './slot.js';

describe('timeToSlot', () => {
  // Read from cardano-cli query slot-number on each network's node.
  const DAY = new Date('2026-12-11T00:00:00Z');

  it('gives the slot a node reports for the same time', () => {
    expect(timeToSlot(DAY, 'mainnet')).toBe(205_380_909);
    expect(timeToSlot(DAY, 'preprod')).toBe(141_264_000);
  });

  it('gives preview its slot from genesis, one second each', () => {
    expect(timeToSlot(DAY, 'preview')).toBe(1_796_947_200 - 1_666_656_000);
  });

  it('floors to the whole second', () => {
    expect(timeToSlot(new Date('2026-12-11T00:00:00.999Z'), 'mainnet')).toBe(205_380_909);
    expect(timeToSlot(new Date('2026-12-11T00:00:01.000Z'), 'mainnet')).toBe(205_380_910);
  });

  it("starts at each network's Shelley start", () => {
    expect(timeToSlot(new Date('2020-07-29T21:44:51Z'), 'mainnet')).toBe(4_492_800);
    expect(timeToSlot(new Date('2022-06-21T00:00:00Z'), 'preprod')).toBe(86_400);
    expect(timeToSlot(new Date('2022-10-25T00:00:00Z'), 'preview')).toBe(0);
  });

  it.each([
    ['mainnet', '2020-07-29T21:44:50.999Z'],
    ['preprod', '2022-06-20T23:59:59Z'],
    ['preview', '2022-10-24T23:59:59Z'],
  ])('throws for a time before the %s Shelley start', (network, time) => {
    expect(() => timeToSlot(new Date(time), network)).toThrow('Shelley start');
  });

  it.each([
    ['an invalid Date', new Date(Number.NaN)],
    ['a string', '2026-12-11T00:00:00Z'],
    ['a number', 1_796_947_200_000],
    ['null', null],
  ])('throws for %s', (_name, time) => {
    expect(() => timeToSlot(time as Date, 'mainnet')).toThrow('time must be a valid Date');
  });

  it.each([['testnet'], ['Mainnet'], ['sanchonet'], ['constructor'], ['']])(
    'throws for the network %j',
    (network) => {
      expect(() => timeToSlot(DAY, network)).toThrow('Unknown network');
    },
  );
});
