/**
 * How far something is from its world's database. No imports: the busy-place and owner-placement
 * qualification scripts read this file too.
 */

/**
 * An owner within this median round trip runs beside its database. Decision (issue 1968): statements
 * inside one region take 1–5 ms, and 10 ms leaves room for a loaded one.
 */
export const NEAR_DATABASE_MS = 10;

/** Decision: seven samples; their median ignores up to three slowed by something else. */
export const ROUND_TRIP_SAMPLES = 7;

export type DatabaseDistance = "near" | "far";

export function databaseDistance(roundTripMs: number): DatabaseDistance {
  return roundTripMs < NEAR_DATABASE_MS ? "near" : "far";
}

/** The middle value; of an even count, the lower of the two in the middle. */
export function median(values: readonly number[]): number {
  if (values.length === 0) throw new Error("no values to take the median of");
  return [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)] as number;
}

/**
 * The median round trip of one statement on one held connection. The first statement isn't counted:
 * it also pays for the connection.
 */
export async function databaseRoundTrip(
  client: { query(text: string): Promise<unknown> },
  clock: () => number = () => performance.now(),
): Promise<number> {
  await client.query("SELECT 1");
  const samples: number[] = [];
  for (let sample = 0; sample < ROUND_TRIP_SAMPLES; sample += 1) {
    const started = clock();
    await client.query("SELECT 1");
    samples.push(clock() - started);
  }
  return median(samples);
}

/** Compare one statement with three issued together on the same warm qualification connection. */
export async function compareDatabaseFlights(
  client: { query(text: string): Promise<unknown> },
  clock: () => number = () => performance.now(),
) {
  const databaseRoundTripMs = await databaseRoundTrip(client, clock);
  const flights: number[] = [];
  for (let sample = 0; sample < ROUND_TRIP_SAMPLES; sample += 1) {
    const started = clock();
    await Promise.all([
      client.query("SELECT 1"),
      client.query("SELECT 1"),
      client.query("SELECT 1"),
    ]);
    flights.push(clock() - started);
  }
  return { databaseRoundTripMs, databaseThreeStatementMs: median(flights) };
}
