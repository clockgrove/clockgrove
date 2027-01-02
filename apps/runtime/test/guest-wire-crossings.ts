import { expect } from "vitest";
import { adminSql } from "./admin-sql.js";

/** The token names the next room at departure. Its owner can accept the
 * next act only after the crossing message has committed there. */
export async function visitUpperPlace(
  environment: Parameters<typeof adminSql>[0],
  worldId: string,
  act: (action: Record<string, string>) => Promise<void>,
) {
  for (const [exit, room] of [
    ["north", "beacon.store"],
    ["south", "beacon.hall"],
  ] as const) {
    await act({ kind: "go", exit });
    await expect
      .poll(() =>
        adminSql(
          environment,
          `SELECT count(*) FROM clockgrove.events WHERE world_id='${worldId}'
       AND event_type='place.arrived' AND payload->>'spaceId'='${room}'`,
        ),
      )
      .toBe("1");
  }
}
