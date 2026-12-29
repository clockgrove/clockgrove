import type { truthOf } from "./world-fixture.js";

export const day = 86_400_000n;

/** The disposable town has one timeline. Count journal appends, never derived rows. */
export async function townWrites(
  sql: ReturnType<typeof truthOf>,
  residents: readonly string[],
  end: bigint,
) {
  const rows: [string | null, string | null, number, number, number][] = JSON.parse(
    await sql(`SELECT coalesce(json_agg(json_build_array(actor_id, subject, physical, cognitive, episodes)), '[]')
      FROM (
        SELECT actor_id, subject, count(*) FILTER (WHERE kind IS NULL) AS physical,
          count(kind) AS cognitive, count(*) FILTER (WHERE kind='EpisodeRecorded') AS episodes
        FROM (
          SELECT actor_id, clockgrove.order_told_field(payload, 'objectId') AS subject, NULL AS kind
          FROM clockgrove.events WHERE simulation_time > ${end - day} AND simulation_time <= ${end}
          UNION ALL
          SELECT actor_id, NULL, event_type FROM clockgrove.cognitive_events
          WHERE simulation_time > ${end - day} AND simulation_time <= ${end}
        ) AS journal GROUP BY actor_id, subject
      ) AS counts`),
  );
  const byResident = Object.fromEntries(
    residents.map((id) => [id, { physical: 0, cognitive: 0, episodes: 0, total: 0 }]),
  );
  let shared = 0;
  let cognitive = 0;
  let total = 0;
  for (const [actor, subject, physical, memories, episodes] of rows) {
    const id = actor !== null && Object.hasOwn(byResident, actor) ? actor : subject;
    const writes = physical + memories;
    total += writes;
    cognitive += memories;
    if (id !== null && Object.hasOwn(byResident, id)) {
      const resident = byResident[id]!;
      resident.physical += physical;
      resident.cognitive += memories;
      resident.episodes += episodes;
      resident.total += writes;
    } else {
      if (memories) throw new Error("cognitive write outside the resident census");
      shared += physical;
    }
  }
  return { total, shared, cognitive, byResident };
}
