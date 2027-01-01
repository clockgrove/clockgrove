import type { RuntimeAuthorizationContext, WorldPartitionScope } from "@clockgrove/application";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";
import {
  authorizeReader,
  broughtMediaWords,
  heldObject,
  lineage,
  notWithdrawn,
  parentCut,
} from "./postgres-visitors.js";

/** What a visitor viewed or played: its kind and words, and the media item or the pack's asset it is. */
export interface OpenedMedia {
  readonly kind: "recording" | "photograph" | "film";
  /** All of its words, however long. */
  readonly words: string;
  /** The play is older than the time its file may be opened in. */
  readonly late: boolean;
  /** The media item, when the caller may open its file. */
  readonly mediaId?: string;
  readonly assetId?: string;
}

/**
 * The photo, recording or film the caller's own `visitor.media` event played, `late` after `withinS`
 * seconds. Undefined for anyone else's event, and for a brought thing whose words were erased or that
 * the caller was not in the room for, or one torn up since.
 */
export async function openedMedia(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: Pick<WorldPartitionScope, "tenantId" | "worldId" | "timelineId">,
  eventId: string,
  withinS: number,
  currentNotice: string | undefined,
): Promise<OpenedMedia | undefined> {
  const { rows } = await withClientTransaction(
    client,
    { authorization, begin: "BEGIN READ ONLY" },
    () =>
      client.query(
        `SELECT payload->>'kind' AS kind,payload->>'mediaId' AS "mediaId",payload->>'assetId' AS "assetId",
            payload->>'text' AS words,recorded_at <= statement_timestamp() - make_interval(secs => $5) AS late,
            clockgrove.media_file_opens($1,$2,payload->>'mediaId',$6) AS opens
           FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND event_id=$4
            AND event_type='visitor.media' AND privacy_class='public_scene'
            AND principal_id=clockgrove.runtime_principal_id()
            -- Torn up since, nobody opens it: a player's item is closed by its own row, the author's by this.
            AND NOT EXISTS (SELECT 1 FROM clockgrove.events AS torn
              WHERE (torn.tenant_id,torn.world_id,torn.timeline_id)=($1,$2,$3) AND torn.event_type='visitor.use'
                AND torn.payload->>'use'='tear' AND torn.payload->>'targetId'=events.payload->>'objectId')`,
        [scope.tenantId, scope.worldId, scope.timelineId, eventId, withinS, currentNotice ?? null],
      ),
  );
  const row = rows[0] as
    | (Pick<OpenedMedia, "kind" | "late"> & {
        words: string | null;
        mediaId: string | null;
        assetId: string | null;
        opens: boolean | null;
      })
    | undefined;
  if (!row) return undefined;
  const { kind, late, mediaId, assetId, opens } = row;
  if (mediaId === null)
    return { kind, late, words: row.words ?? "", ...(assetId !== null && { assetId }) };
  const words = await broughtMediaWords(client, authorization, scope, eventId);
  return words === undefined ? undefined : { kind, late, words, ...(opens && { mediaId }) };
}

/** The things torn up in this timeline, or in its parent before the fork: no earlier view of them is told. */
export function tornThings(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: Parameters<typeof parentCut>[1],
): Promise<ReadonlySet<string>> {
  return withClientTransaction(client, { authorization, begin: "BEGIN READ ONLY" }, async () => {
    const cut = await parentCut(client, scope, false);
    const { rows } = await client.query(
      `SELECT payload->>'targetId' AS thing ${lineage}
         AND event_type='visitor.use' AND payload->>'use'='tear'`,
      [
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        scope.partitionId,
        scope.spaceId,
        cut?.parent ?? null,
        cut?.sequence ?? null,
      ],
    );
    return new Set((rows as { thing: string }[]).map(({ thing }) => thing));
  });
}

/** Decision: a much answered thing names its marks 20 at a time, a screen of them, the latest first. */
const MARKS_TOLD = 20;

/** What was done to a thing besides leaving it: written on, torn up, or linked to another. */
export interface ThingMark {
  readonly eventId: string;
  /** `answers`: it answers `other`; `answered`: `other` answers it. */
  readonly act: "written" | "torn" | "answers" | "answered";
  readonly personaId: string;
  readonly simulationTime: bigint;
  readonly other: string | null;
}

/** One recorded event that put a thing where others can find it, or brought it into the world. */
export interface ThingLeaving {
  readonly eventId: string;
  readonly act: "brought" | "drop" | "placeInContainer" | "give";
  readonly personaId: string;
  readonly simulationTime: bigint;
}

/**
 * Who brought `objectId` into the caller's timeline and who last put it down, in or into other
 * hands, oldest first, through `through`; empty when nobody has. And what was done to it since, oldest
 * first: the last `MARKS_TOLD`, or the last before `before`, a place in the journal. `earlier` is the
 * next `before`, when there are more.
 */
export function thingLeavings(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: Parameters<typeof authorizeReader>[2],
  objectId: string,
  through: bigint,
  before?: string,
  perceived?: readonly string[],
): Promise<{
  readonly leavings: readonly ThingLeaving[];
  readonly marks: readonly ThingMark[];
  readonly earlier?: string;
}> {
  return withClientTransaction(client, { authorization, begin: "BEGIN READ ONLY" }, async () => {
    const { cut } = await authorizeReader(client, authorization, scope);
    const values = [
      scope.tenantId,
      scope.worldId,
      scope.timelineId,
      scope.partitionId,
      scope.spaceId,
      cut?.parent ?? null,
      cut?.sequence ?? null,
      through.toString(),
      objectId,
    ];
    const { rows } = await client.query(
      `SELECT DISTINCT ON (event_type) event_id AS "eventId",
         coalesce(payload#>>'{action,kind}','brought') AS act,payload->>'personaId' AS "personaId",
         simulation_time::text AS "simulationTime"
       ${lineage} AND partition_sequence<=$8 AND ${heldObject}=$9
         AND (event_type='visitor.brought' OR event_type='visitor.mobility'
           AND payload#>>'{action,kind}' IN ('drop','placeInContainer','give'))
       AND ($10::text[] IS NULL OR event_id=ANY($10))
       ORDER BY event_type,partition_sequence DESC`,
      [...values, perceived ?? null],
    );
    // A link to a thing that was deleted is told no more.
    const marks = await client.query(
      `SELECT event_id AS "eventId",attribution->>'personaId' AS "personaId",
         simulation_time::text AS "simulationTime",partition_sequence::text AS sequence,
         CASE event_type WHEN 'visitor.written' THEN 'written' WHEN 'visitor.use' THEN 'torn'
           ELSE CASE WHEN payload->>'objectId'=$9 THEN 'answers' ELSE 'answered' END END AS act,
         CASE WHEN event_type='visitor.replied' THEN
           CASE WHEN payload->>'objectId'=$9 THEN payload->>'answers' ELSE payload->>'objectId' END END AS other
       ${lineage} AND partition_sequence<=$8 AND ($10::bigint IS NULL OR partition_sequence<$10) AND (
         event_type='visitor.written' AND payload->>'objectId'=$9
         OR event_type='visitor.use' AND payload->>'use'='tear' AND payload->>'targetId'=$9
         OR event_type='visitor.replied' AND $9 IN (payload->>'objectId',payload->>'answers')
           ${notWithdrawn(scope, "events.payload->>'objectId'")}${notWithdrawn(scope, "events.payload->>'answers'")})
       AND ($11::text[] IS NULL OR event_id=ANY($11))
       ORDER BY partition_sequence DESC LIMIT ${MARKS_TOLD + 1}`,
      [...values, before ?? null, perceived ?? null],
    );
    const told = marks.rows.slice(0, MARKS_TOLD) as (Omit<ThingMark, "simulationTime"> & {
      simulationTime: string;
      sequence: string;
    })[];
    const timed = <T extends { simulationTime: string }>(row: T) => ({
      ...row,
      simulationTime: BigInt(row.simulationTime),
    });
    return {
      leavings: (rows as (Omit<ThingLeaving, "simulationTime"> & { simulationTime: string })[]).map(
        timed,
      ),
      marks: told.map(({ sequence: _, ...mark }) => timed(mark)).reverse(),
      ...(marks.rows.length > MARKS_TOLD && { earlier: told.at(-1)!.sequence }),
    };
  });
}
