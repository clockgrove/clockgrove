import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import type { PostgreSqlClient } from "./postgres-transaction.js";
import { withClientTransaction } from "./postgres-transaction.js";
import { MEDIA_ITEM_LOCK } from "./postgres-visitors.js";

// Items the media desk no longer keeps (issue 1930; db/schema/28_media_desk_gone.sql). These run for
// the runtime itself, over every world, and answer no caller.

/** An item queued as gone from the desk, until its words are forgotten and nothing of it stands. */
export interface GoneMedia {
  readonly tenantId: string;
  readonly worldId: string;
  readonly item: string;
  /** Whose item it is, as the desk knows them. */
  readonly sender: string;
  /** Its words are still kept. */
  readonly held: boolean;
}

/** A thing a gone item became, where it still stands. */
export interface GoneMediaPlace {
  readonly thing: string;
  readonly timelineId: string;
  readonly spaceId: string;
}

/** Queues the item a verified desk message names; false when that world keeps no such item. */
export async function mediaDeskTold(
  client: PostgreSqlClient,
  message: { readonly world: string; readonly sender: string; readonly item: string },
): Promise<boolean> {
  const { rows } = await withClientTransaction(client, {}, () =>
    client.query("SELECT world_id FROM clockgrove.media_desk_told($1,$2,$3)", [
      message.world,
      message.sender,
      message.item,
    ]),
  );
  return rows.length > 0;
}

/** Takes up to `most` kept items due to be compared with the desk, by world. */
export async function mediaToCompare(client: PostgreSqlClient, most: number) {
  const { rows } = await withClientTransaction(client, {}, () =>
    client.query(
      `SELECT tenant_id AS "tenantId", world_id AS "worldId", array_agg(item_id) AS items
         FROM clockgrove.media_desk_compare_due($1) GROUP BY tenant_id, world_id`,
      [most],
    ),
  );
  return rows as { tenantId: string; worldId: string; items: string[] }[];
}

/** Records which of a world's `asked` items the desk said it doesn't keep. */
export async function mediaCompared(
  client: PostgreSqlClient,
  world: { readonly tenantId: string; readonly worldId: string },
  asked: readonly string[],
  missing: readonly string[],
): Promise<void> {
  await withClientTransaction(client, {}, () =>
    client.query("SELECT clockgrove.media_desk_compared($1,$2,$3,$4)", [
      world.tenantId,
      world.worldId,
      asked,
      missing,
    ]),
  );
}

/** Takes up to `most` queued items whose next try is due, or only `item`. */
export async function goneMediaDue(
  client: PostgreSqlClient,
  most: number,
  item?: string,
): Promise<readonly GoneMedia[]> {
  const { rows } = await withClientTransaction(client, {}, () =>
    client.query(
      `SELECT tenant_id AS "tenantId", world_id AS "worldId", item_id AS item,
              principal_id AS sender, held FROM clockgrove.media_desk_gone_due($1,$2)`,
      [most, item ?? null],
    ),
  );
  return rows as unknown as GoneMedia[];
}

/**
 * Forgets a queued item as its bringer's deletion does, as the world's system principal and under the
 * lock a bring of it shares. Answers with the storage keys of erased artifacts still in the bucket.
 */
export function forgetGoneMedia(
  client: PostgreSqlClient,
  { tenantId, worldId, item }: GoneMedia,
): Promise<readonly string[]> {
  const authorization: RuntimeAuthorizationContext = {
    tenantId: decodeOpaqueId(tenantId, "TenantId"),
    principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
  };
  return withClientTransaction(client, { authorization }, async () => {
    const key = [tenantId, worldId, item];
    await client.query(`SELECT pg_advisory_xact_lock(${MEDIA_ITEM_LOCK})`, key);
    const { rows } = await client.query(
      "SELECT storage_key AS key FROM clockgrove.forget_gone_media($1,$2,$3)",
      key,
    );
    return (rows as { key: string }[]).map((row) => row.key);
  });
}

/** Where the thing a queued item became still stands. */
export async function goneMediaPlaces(
  client: PostgreSqlClient,
  { tenantId, worldId, item }: GoneMedia,
): Promise<readonly GoneMediaPlace[]> {
  const { rows } = await withClientTransaction(client, {}, () =>
    client.query(
      `SELECT thing, timeline_id AS "timelineId", space_id AS "spaceId"
         FROM clockgrove.gone_media_places($1,$2,$3)`,
      [tenantId, worldId, item],
    ),
  );
  return rows as unknown as GoneMediaPlace[];
}

/** Takes an item off the queue; false while its words are kept or it still stands somewhere. */
export async function goneMediaDone(
  client: PostgreSqlClient,
  { tenantId, worldId, item }: GoneMedia,
): Promise<boolean> {
  const { rows } = await withClientTransaction(client, {}, () =>
    client.query("SELECT clockgrove.gone_media_done($1,$2,$3) AS done", [tenantId, worldId, item]),
  );
  return (rows[0] as { done: boolean }).done;
}
