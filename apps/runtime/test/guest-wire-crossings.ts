import { expect } from "vitest";
import { adminSql } from "./admin-sql.js";

/** The token names the next room at departure. Its owner can accept the
 * next act only after the crossing message has committed there. */
export async function visitUpperPlace(
  environment: Parameters<typeof adminSql>[0],
  worldId: string,
  act: (action: Record<string, string>) => Promise<unknown>,
) {
  for (const [exit, room, arrivals] of [
    ["north", "beacon.store", "1"],
    ["south", "beacon.hall", "2"],
  ] as const) {
    expect(await act({ kind: "go", exit })).toMatchObject({ crossing: { spaceId: room } });
    await expect
      .poll(() =>
        adminSql(
          environment,
          `SELECT count(DISTINCT causation_id) FROM clockgrove.events
            WHERE world_id='${worldId}' AND event_type='place.arrived'
              AND causation_id IN (SELECT event_id FROM clockgrove.events
                WHERE world_id='${worldId}' AND event_type='place.departed')`,
        ),
      )
      .toBe(arrivals);
  }
}
