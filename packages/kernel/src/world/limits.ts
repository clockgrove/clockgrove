export const MAX_TIME = (1n << 63n) - 1n;
export const WETNESS_SCALE = 100_000_000n;
/** #1965 keeps the same event allowance per resident as the 4,096 for 128 residents.
 * A single atomic group can include every resident even with just one decision due. */
// package-export
export const MAX_EVENTS_PER_CALL = 409_600;
/** The decision budget of one `world.advance` call (its payload's ceiling), and of one moving command. */
export const MAX_INPUTS_PER_CALL = 1024;
/** A scheduled decision runs one `world.advance` step with this event budget. */
export const SCHEDULED_MAX_EVENTS = MAX_EVENTS_PER_CALL;

export function clamp(value: bigint): bigint {
  return value < 0n ? 0n : value > 10000n ? 10000n : value;
}
