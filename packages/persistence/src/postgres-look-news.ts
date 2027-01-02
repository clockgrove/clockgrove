import { FLASHBACK_BOUNDS } from "@clockgrove/contracts";
import { gameEndingsSql } from "./postgres-feed-cursors.js";
import type { PlaceGlance } from "./postgres-place-glance.js";
import { decodeSceneReplay } from "./postgres-scene-replay.js";
import { record, text } from "./postgres-world-command.js";
import { birthStateSql, storedBirth } from "./postgres-world-provisioning.js";

export interface LookDelivery {
  through: bigint;
  ready: "all" | "town" | "none";
  memory?: PlaceGlance;
  history?: { id: string; summary: Record<string, unknown> };
  news?: {
    entering: boolean;
    placeId?: string;
    within: number;
    starts: readonly { partition: string; pack: string | undefined; sequence: string }[];
  };
}

export function deliveryHint(delivery?: LookDelivery) {
  if (!delivery) return;
  const { through, ready, news, memory } = delivery;
  const fence = memory?.fence;
  return {
    through: String(through),
    ready,
    history: delivery.history,
    news,
    ...(memory &&
      fence && {
        partition: fence.partitionId,
        stream: fence.streamId,
        epoch: String(fence.routingEpoch),
        generation: String(fence.ownerGeneration),
        revision: String(memory.revision),
        head: String(memory.headSequence),
        hash: memory.packContentHash,
      }),
  };
}

const hint = "($11::jsonb->'delivery')";
const news = `(${hint}->'news')`;
const principal = "clockgrove.runtime_principal_id()";
const head = 'place."coveredHeadSequence"::bigint';

// Keep caller setup upstream of both reads and writes. A failed fence must
// return the stale probe but never reach either cursor upsert.
export function deliverLook(delivery: LookDelivery, load: boolean, watching: boolean) {
  return (read: string) => {
    const eligible = ` , place AS MATERIALIZED (${read}),
    checked AS MATERIALIZED (SELECT place.*,CASE WHEN "packContentHash"=$11::jsonb->>'pack' AND $11::jsonb ? 'entry'
      THEN $11::jsonb->'entry' ELSE clockgrove.look_entry($1,$2) END AS entry FROM place WHERE allowed AND
      (${hint}->>'ready'='all' OR (${hint}->>'ready'='town' AND unattended IS NULL))
      AND (sealed_deadline IS NULL OR sealed_deadline::bigint > (${hint}->>'through')::bigint
        OR jsonb_path_exists(coalesce(journal_clock_event->'clockPolicy',clock_policy,genesis_clock_policy),
           'strict $[1][*] ? (@[0] == "running" && @[1][1] == false)'))
      ${
        load
          ? ""
          : `AND partition_id=${hint}->>'partition' AND stream_id=${hint}->>'stream'
        AND routing_epoch=${hint}->>'epoch' AND generation=${hint}->>'generation'
        AND revision=${hint}->>'revision' AND "coveredHeadSequence"=${hint}->>'head'
        AND "packContentHash"=${hint}->>'hash'`
      }),
    admitted AS MATERIALIZED (SELECT * FROM checked WHERE anchor IS NOT NULL AND NOT (entry->'denied' ? anchor)
      AND (${news}->>'placeId' IS NULL OR anchor=${news}->>'placeId'))
    ${
      delivery.history
        ? `, recorded AS (
      INSERT INTO clockgrove.player_history
        (tenant_id,world_id,timeline_id,principal_id,act_id,partition_id,through_sequence,summary)
      SELECT $1,$2,$3,${principal},${hint}->'history'->>'id',place.partition_id,${head},
        CASE WHEN ${hint}#>>'{history,summary,outcome,placeId}'=anchor
          THEN ${hint}#>'{history,summary}' ELSE (${hint}#>'{history,summary}') #- '{outcome,performed}' END
      FROM admitted place ON CONFLICT DO NOTHING
    )`
        : ""
    }
    `;
    const insert = `INSERT INTO clockgrove.member_feed_cursors AS c
      (tenant_id,world_id,timeline_id,principal_id,journal_position,simulation_time,`;
    const values = `SELECT $1,$2,$3,${principal},0,clockgrove.feed_cursor_baseline($1,$2,$3),place.partition_id,${head}`;
    const conflict = "ON CONFLICT (tenant_id,world_id,timeline_id,principal_id) DO UPDATE SET";
    if (!delivery.news)
      return `${eligible}, saved AS (
      ${insert} look_partition_id,look_sequence,guest_opening)
      ${values},entry->>'opening' FROM admitted place
      ${conflict} look_partition_id=excluded.look_partition_id,look_sequence=CASE WHEN c.look_partition_id=excluded.look_partition_id THEN greatest(c.look_sequence,excluded.look_sequence) ELSE excluded.look_sequence END,guest_opening=coalesce(c.guest_opening,excluded.guest_opening)
      WHERE c.look_partition_id IS DISTINCT FROM excluded.look_partition_id OR c.look_sequence<excluded.look_sequence
        OR (c.guest_opening IS NULL AND excluded.guest_opening IS NOT NULL)
      RETURNING CASE WHEN old.guest_opening IS NULL THEN new.guest_opening END AS opening
    ) SELECT place.*,(SELECT opening FROM saved) AS saved_opening, EXISTS(SELECT FROM admitted) AS saved FROM place`;

    // OLD is the locked version, even when another look advanced it while
    // this statement waited. The outer snapshot alone cannot tell us that.
    return `${eligible}, bounds AS MATERIALIZED (
      SELECT p.partition_id,p.covered_head_sequence AS last
      FROM admitted place JOIN clockgrove.partition_states p
        ON p.tenant_id=$1 AND p.world_id=$2 AND p.timeline_id=$3
    ), claimed AS (
      ${insert} guest_partition_id,guest_partition_sequence,guest_seen_at,guest_watched_from,guest_game_positions,guest_opening)
      ${values}, statement_timestamp(),${watching ? head : "NULL::bigint"},
        ${watching ? "'{}'::jsonb" : "(SELECT jsonb_object_agg(partition_id,last) FROM bounds)"},
        ${!watching && delivery.news.entering ? "entry->>'opening'" : "NULL::text"}
      FROM admitted place ${watching ? "" : "WHERE position->>'sequence' IS NOT NULL"}
      ${conflict}
        guest_seen_at=greatest(c.guest_seen_at,excluded.guest_seen_at),
        guest_partition_id=excluded.guest_partition_id,guest_partition_sequence=excluded.guest_partition_sequence,
        guest_watched_from=coalesce(c.guest_watched_from,excluded.guest_watched_from),
        guest_opening=coalesce(c.guest_opening,excluded.guest_opening),
        guest_game_positions=(SELECT coalesce(jsonb_object_agg(k,greatest((c.guest_game_positions->>k)::bigint,v::bigint)),c.guest_game_positions)
          FROM jsonb_each_text(excluded.guest_game_positions) positions(k,v))
      WHERE c.guest_partition_id IS DISTINCT FROM excluded.guest_partition_id
        OR c.guest_partition_sequence IS NULL OR c.guest_partition_sequence<=excluded.guest_partition_sequence
      RETURNING CASE WHEN old.guest_partition_id=new.guest_partition_id THEN old.guest_partition_sequence END AS prior,
        old.guest_game_positions AS games,CASE WHEN old.guest_opening IS NULL THEN new.guest_opening END AS opening
    ), cut AS MATERIALIZED (
      SELECT place.partition_id,place."packContentHash",claimed.*,coalesce(prior,${watching ? head : "(position->>'sequence')::bigint"}) AS consumed,
        ${head} AS last FROM admitted place CROSS JOIN claimed
    ), remembered AS MATERIALIZED (
      SELECT cut.*,(SELECT max(n) FROM jsonb_array_elements(${news}->'starts') starts(item) CROSS JOIN LATERAL (SELECT (item->>'sequence')::bigint AS n) at_head
        WHERE item->>'partition'=cut.partition_id AND item->>'pack'=cut."packContentHash"
        AND n<=consumed-CASE WHEN prior IS NULL THEN 1 ELSE 0 END
        AND NOT EXISTS(SELECT FROM clockgrove.taken_back gone WHERE gone.tenant_id=$1 AND gone.timeline_id=$3
          AND gone.partition_id=cut.partition_id AND gone.after_sequence<n AND gone.through_sequence>=n)) AS seed
      -- A first arrival can hear a warning on the join event itself.
      FROM cut WHERE consumed<last OR (prior IS NULL AND consumed=last AND (${news}->>'entering')::boolean)
    ), origins AS MATERIALIZED (
      -- A rule can commit after the last look and before eviction. Supply a verified
      -- start for short live histories. Older gaps still use the snapshot reader.
      SELECT remembered.*, CASE WHEN seed IS NULL AND last<=${FLASHBACK_BOUNDS.catchUpEvents}
        AND NOT starts_with($3,'branch:') THEN
        (SELECT ${birthStateSql} FROM clockgrove_birth.world_birth_states birth
          WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND content_hash=remembered."packContentHash")
        END AS origin FROM remembered
    ), replay AS MATERIALIZED (
      SELECT origins.*, CASE WHEN origin IS NOT NULL THEN 0 ELSE seed END AS first FROM origins
    )
    SELECT place.*, EXISTS(SELECT FROM admitted) AS recorded, (SELECT opening FROM cut) AS opening,(SELECT prior IS NULL AND NOT ${watching} FROM cut) AS at_join,
      (SELECT consumed::text FROM cut) AS consumed,
      (SELECT jsonb_build_object('from',first::text,'origin',origin,
        'events',CASE WHEN first IS NOT NULL THEN clockgrove.look_replay($1,$2,$3,replay.partition_id,$4,$5,$6,first,last,$7) END,
        'withdrawn',CASE WHEN first IS NOT NULL THEN ARRAY(SELECT payload->>'objectId' FROM clockgrove.events
          WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND event_type='visitor.withdrawn') END,
        'media',ARRAY(SELECT jsonb_build_object('id',e.event_id,
          'words',clockgrove.brought_media_words($1,$2,$3,e.event_id),
          'late',e.recorded_at<=statement_timestamp()-make_interval(secs=>(${news}->>'within')::int))
          FROM clockgrove.events e WHERE e.tenant_id=$1 AND e.world_id=$2 AND e.timeline_id=$3
          AND e.partition_id=replay.partition_id AND e.partition_sequence>consumed AND e.partition_sequence<=last
          AND e.event_type='visitor.media' AND NOT EXISTS (SELECT FROM clockgrove.events torn
            WHERE torn.tenant_id=$1 AND torn.world_id=$2 AND torn.timeline_id=$3 AND torn.event_type='visitor.use'
            AND torn.payload->>'use'='tear' AND torn.payload->>'targetId'=e.payload->>'objectId')),
        'mine',ARRAY(SELECT payload->>'objectId' FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2
          AND timeline_id=$3 AND partition_id=replay.partition_id AND event_type='visitor.brought'
          AND principal_id=${principal} AND attribution->>'worldMembershipId'=$5 AND attribution->>'personaId'=$6)
      ) FROM replay) AS unread,
      ARRAY(SELECT jsonb_build_object('event_id',e.event_id,'membership_id',who.membership_id,
        'persona_id',who.persona_id,'fact',e.payload->'fact')
        FROM (SELECT bounds.partition_id,coalesce((cut.games->>bounds.partition_id)::bigint,0) AS prior,bounds.last AS head
          FROM bounds CROSS JOIN cut WHERE NOT ${watching} OFFSET 0) b
        ${gameEndingsSql("$1", "$2", "$3", "place.partition_id", "$5", "$6")}
        ORDER BY e.journal_position) AS notices
    FROM place`;
  };
}

export function decodeLookNews(
  row: Record<string, unknown>,
  content: Parameters<typeof decodeSceneReplay>[1],
  brought: Parameters<typeof decodeSceneReplay>[2],
) {
  const data = row.unread === null ? undefined : record(row.unread, "unread events");
  const replay = data && decodeSceneReplay(data, content, brought);
  if (data && data.from !== null && !replay) throw new TypeError("Missing guest replay");
  return {
    consumed: row.consumed === null ? null : BigInt(text(row, "consumed")),
    atJoin: row.at_join === true,
    opening: row.opening === null ? undefined : text(row, "opening"),
    notices: row.notices as {
      event_id: string;
      membership_id: string;
      persona_id: string;
      fact: unknown;
    }[],
    replay,
    origin: data?.origin ? storedBirth(record(data.origin, "birth"), content.resources) : undefined,
    media: new Map(
      (data?.media as { id: string; words: string | null; late: boolean }[] | undefined)?.map(
        (m) => [m.id, m],
      ),
    ),
    mine: new Set(data?.mine as string[] | undefined),
  };
}
