import { setTimeout } from "node:timers/promises";
import { expect } from "vitest";

/** Decision: 500 ms without a message on any connection is a quiet wire; a local query takes under 10. */
const QUIET_MS = 500;

import type { RoundTrip } from "../../../../packages/testkit/src/round-trips.js";

export { type RoundTrip, wire } from "../../../../packages/testkit/src/round-trips.js";

/** One fresh caller check followed by one act preparation. */
export const ONCE = {
  connections: 2,
  statements: [
    "SELECT clockgrove.check_caller($1,$2,$3,$4,$5,$6,$7,$8,$9) AS facts",
    "SELECT act.*, (SELECT jsonb_build_object( 'pack_id', pack_id, 'pack_version', pack_version, 'content_hash', content_hash, 'shop_quote_salt', shop_quote_salt) FROM clockgrove_birth.pack_installations WHERE act.tenant_member AND act.status IS NULL AND tenant_id=$1 AND world_id=$2) AS installation FROM clockgrove.prepare_world_act($1, $2, $3, $4, $5, $6, $7, $8::bytea, $9, $10, $11, NULL::text[]) AS act",
  ],
};

export async function quietWire(trips: readonly RoundTrip[]) {
  // The act before this one is answered while work its commit started still asks PostgreSQL.
  for (let seen = -1; seen !== trips.length; await setTimeout(QUIET_MS)) seen = trips.length;
}

/** What an act sent before the statement that writes it, and `apart` from the connection it is on. */
export async function before(
  trips: RoundTrip[],
  act: () => Promise<void>,
  writes: string,
  apart = false,
) {
  await quietWire(trips);
  trips.length = 0;
  await act();
  const write = trips.findIndex(({ statement }) => statement.includes(writes));
  expect(write).toBeGreaterThan(-1);
  const asked = trips
    .slice(0, write)
    .filter(({ connection }) => !apart || connection !== trips[write]?.connection);
  return {
    connections: new Set(asked.map(({ connection }) => connection)).size,
    statements: asked.map(({ statement }) => statement.replaceAll(/\s+/gu, " ").trim()),
  };
}
