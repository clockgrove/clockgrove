import type { truthOf } from "./world-fixture.js";

export const day = 86_400_000n;

/** The disposable town has one timeline. Count journal appends, never derived rows. */
export async function townWrites(
  sql: ReturnType<typeof truthOf>,
  residents: readonly string[],
  end: bigint,
) {
  const rows: [string | null, number, number, number][] = JSON.parse(
    await sql(`SELECT coalesce(json_agg(json_build_array(resident, physical, cognitive, episodes)), '[]')
      FROM (
        SELECT resident, count(*) FILTER (WHERE kind IS NULL) AS physical,
          count(kind) AS cognitive, count(*) FILTER (WHERE kind='EpisodeRecorded') AS episodes
        FROM (
          SELECT clockgrove.order_told_field(payload, 'objectId') AS resident, NULL AS kind
          FROM clockgrove.events WHERE simulation_time > ${end - day} AND simulation_time <= ${end}
          UNION ALL
          SELECT actor_id, event_type FROM clockgrove.cognitive_events
          WHERE simulation_time > ${end - day} AND simulation_time <= ${end}
        ) AS journal GROUP BY resident
      ) AS counts`),
  );
  const byResident = Object.fromEntries(
    residents.map((id) => [id, { physical: 0, cognitive: 0, episodes: 0, total: 0 }]),
  );
  let shared = 0;
  let cognitive = 0;
  let total = 0;
  for (const [id, physical, memories, episodes] of rows) {
    const writes = physical + memories;
    total += writes;
    cognitive += memories;
    if (id !== null && Object.hasOwn(byResident, id)) {
      byResident[id] = { physical, cognitive: memories, episodes, total: writes };
    } else {
      if (memories) throw new Error("cognitive write outside the resident census");
      shared += physical;
    }
  }
  return { total, shared, cognitive, byResident };
}
