import type { RuntimeAuthorizationContext, WorldPartitionScope } from "@clockgrove/application";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";
import { authorizeReader, broughtMediaWords, heldObject, lineage } from "./postgres-visitors.js";

/** What a visitor just opened: its kind, and the desk item or the pack's asset it is. */
export interface OpenedMedia {
  readonly kind: "recording" | "photograph" | "film";
  readonly mediaId?: string;
  readonly assetId?: string;
}

/**
 * The photo, recording or film the caller's own `visitor.media` event of the last `withinS` seconds
 * opened. Undefined for anyone else's event, an older one, and a brought thing whose words were
 * erased or that the caller was not in the room for.
 */
export async function openedMedia(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: Pick<WorldPartitionScope, "tenantId" | "worldId" | "timelineId">,
  eventId: string,
  withinS: number,
): Promise<OpenedMedia | undefined> {
  const { rows } = await withClientTransaction(
    client,
    { authorization, begin: "BEGIN READ ONLY" },
    () =>
      client.query(
        `SELECT payload->>'kind' AS kind,payload->>'mediaId' AS "mediaId",payload->>'assetId' AS "assetId"
           FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND event_id=$4
            AND event_type='visitor.media' AND privacy_class='public_scene'
            AND principal_id=clockgrove.runtime_principal_id()
            AND recorded_at > statement_timestamp() - make_interval(secs => $5)`,
        [scope.tenantId, scope.worldId, scope.timelineId, eventId, withinS],
      ),
  );
  const row = rows[0] as
    | { kind: OpenedMedia["kind"]; mediaId: string | null; assetId: string | null }
    | undefined;
  if (!row) return undefined;
  if (row.mediaId === null)
    return { kind: row.kind, ...(row.assetId !== null && { assetId: row.assetId }) };
  const words = await broughtMediaWords(client, authorization, scope, eventId);
  return words === undefined ? undefined : { kind: row.kind, mediaId: row.mediaId };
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
 * hands, oldest first, through `through`; empty when nobody has.
 */
export function thingLeavings(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: Parameters<typeof authorizeReader>[2],
  objectId: string,
  through: bigint,
): Promise<readonly ThingLeaving[]> {
  return withClientTransaction(client, { authorization }, async () => {
    const { cut } = await authorizeReader(client, authorization, scope);
    const { rows } = await client.query(
      `SELECT DISTINCT ON (event_type) event_id AS "eventId",
         coalesce(payload#>>'{action,kind}','brought') AS act,payload->>'personaId' AS "personaId",
         simulation_time::text AS "simulationTime"
       ${lineage} AND partition_sequence<=$8 AND ${heldObject}=$9
         AND (event_type='visitor.brought' OR event_type='visitor.mobility'
           AND payload#>>'{action,kind}' IN ('drop','placeInContainer','give'))
       ORDER BY event_type,partition_sequence DESC`,
      [
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        scope.partitionId,
        scope.spaceId,
        cut?.parent ?? null,
        cut?.sequence ?? null,
        through.toString(),
        objectId,
      ],
    );
    return (rows as (Omit<ThingLeaving, "simulationTime"> & { simulationTime: string })[]).map(
      ({ eventId, act, personaId, simulationTime }) => ({
        eventId,
        act,
        personaId,
        simulationTime: BigInt(simulationTime),
      }),
    );
  });
}
