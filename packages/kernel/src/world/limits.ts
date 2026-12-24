export const MAX_TIME = (1n << 63n) - 1n;
export const WETNESS_SCALE = 100_000_000n;
/** The event budget of one `world.advance` call (its payload's ceiling), and of one moving command. */
export const MAX_EVENTS_PER_CALL = 4096;
/** The decision budget of one `world.advance` call (its payload's ceiling), and of one moving command. */
export const MAX_INPUTS_PER_CALL = 1024;
/** A scheduled decision runs one `world.advance` step with this event budget. */
export const SCHEDULED_MAX_EVENTS = 4096;

export function clamp(value: bigint): bigint {
  return value < 0n ? 0n : value > 10000n ? 10000n : value;
}
