/**
 * Converts a UTC time to the slot holding it on a named network.
 *
 * @module cardano/slot
 */

/** Each network's Shelley start, as UNIX seconds and the slot it begins. */
const SHELLEY_START: Readonly<Record<string, { unix: number; slot: number }>> = {
  mainnet: { unix: 1_596_059_091, slot: 4_492_800 },
  preprod: { unix: 1_655_769_600, slot: 86_400 },
  preview: { unix: 1_666_656_000, slot: 0 },
};

/**
 * The slot holding a UTC time on a named network, for example to publish a
 * vote's window in slots.
 *
 * The time is floored to the whole second, then
 * `slot = unixSeconds - shelleyStartUnix + shelleyStartSlot`:
 *
 * | Network   | Shelley start (UTC)    | Its slot  |
 * | --------- | ---------------------- | --------- |
 * | `mainnet` | `2020-07-29T21:44:51Z` | 4,492,800 |
 * | `preprod` | `2022-06-21T00:00:00Z` | 86,400    |
 * | `preview` | `2022-10-25T00:00:00Z` | 0         |
 *
 * This assumes one-second slots from the Shelley start onward, as every era
 * since Shelley has had. A future change of slot length would change the
 * conversion for times after it.
 *
 * @param time - The time to convert.
 * @param network - `mainnet`, `preprod` or `preview`.
 * @returns The slot number.
 * @throws Error if `time` is not a valid `Date`, the network is not one of
 *   the three, or the time is before the network's Shelley start.
 *
 * @example
 * ```ts
 * timeToSlot(new Date('2026-12-11T00:00:00Z'), 'mainnet'); // 205_380_909
 * timeToSlot(new Date('2026-12-11T00:00:00Z'), 'preprod'); // 141_264_000
 * ```
 */
export function timeToSlot(time: Date, network: string): number {
  if (!(time instanceof Date) || Number.isNaN(time.getTime())) {
    throw new Error('time must be a valid Date');
  }
  if (typeof network !== 'string' || !Object.hasOwn(SHELLEY_START, network)) {
    throw new Error(`Unknown network ${String(network)}; use mainnet, preprod or preview`);
  }
  const start = SHELLEY_START[network];
  const seconds = Math.floor(time.getTime() / 1000);
  if (seconds < start.unix) {
    throw new Error(`${time.toISOString()} is before the ${network} Shelley start`);
  }
  return seconds - start.unix + start.slot;
}
