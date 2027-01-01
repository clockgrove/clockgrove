import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import type { PostgreSqlClient } from "./postgres-transaction.js";
import { withClientTransaction } from "./postgres-transaction.js";
import { MEDIA_ITEM_LOCK } from "./postgres-visitors.js";

/** A queued withdrawal until its words are forgotten and nothing of it stands. */
export interface GoneMedia {
  readonly tenantId: string;
  readonly worldId: string;
  readonly item: string;
  /** The player who brought the item. */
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

/** Takes up to `most` queued items whose next try is due, or only `item`. */
export async function goneMediaDue(
  client: PostgreSqlClient,
  most: number,
  item?: string,
): Promise<readonly GoneMedia[]> {
  const { rows } = await withClientTransaction(client, {}, () =>
    client.query(
      `SELECT tenant_id AS "tenantId", world_id AS "worldId", item_id AS item,
              principal_id AS sender, held FROM clockgrove.media_gone_due($1,$2)`,
      [most, item ?? null],
    ),
  );
  return rows as unknown as GoneMedia[];
}

/**
 * Forgets each queued item as its bringer's deletion does, as the world's system principal and under the
 * lock a bring of it shares. Answers with the storage keys of erased artifacts still in the bucket.
 */
export function forgetGoneMedia(
  client: PostgreSqlClient,
  { tenantId, worldId, item }: GoneMedia,
  items: readonly string[] = [item],
): Promise<readonly string[]> {
  const authorization: RuntimeAuthorizationContext = {
    tenantId: decodeOpaqueId(tenantId, "TenantId"),
    principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
  };
  return withClientTransaction(client, { authorization }, async () => {
    const key = [tenantId, worldId, items];
    await client.query(
      `SELECT pg_advisory_xact_lock(${MEDIA_ITEM_LOCK.replace("$3", "item")})
         FROM unnest($3::text[]) AS item ORDER BY item`,
      key,
    );
    const { rows } = await client.query(
      `SELECT storage_key AS key FROM unnest($3::text[]) AS item
         CROSS JOIN LATERAL clockgrove.forget_gone_media($1,$2,item)`,
      key,
    );
    return (rows as { key: string }[]).map((row) => row.key);
  });
}

/** Where each queued item's thing still stands, in page order. */
export function goneMediaPlaces(
  client: PostgreSqlClient,
  item: GoneMedia,
): Promise<readonly GoneMediaPlace[]>;
export function goneMediaPlaces(
  client: PostgreSqlClient,
  page: readonly GoneMedia[],
): Promise<readonly (GoneMediaPlace & { index: number })[]>;
export async function goneMediaPlaces(
  client: PostgreSqlClient,
  input: GoneMedia | readonly GoneMedia[],
): Promise<readonly GoneMediaPlace[]> {
  const page = "item" in input ? [input] : input;
  const { rows } = await withClientTransaction(client, {}, () =>
    client.query(
      `SELECT position::integer - 1 AS index, thing, timeline_id AS "timelineId", space_id AS "spaceId"
         FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS queued(entry, position)
         CROSS JOIN LATERAL clockgrove.gone_media_places(
           entry->>'tenantId',entry->>'worldId',entry->>'item')
        ORDER BY position`,
      [JSON.stringify(page)],
    ),
  );
  const places = rows as unknown as (GoneMediaPlace & { index: number })[];
  return "item" in input
    ? places.map(({ thing, timelineId, spaceId }) => ({ thing, timelineId, spaceId }))
    : places;
}

/** Count items removed from the queue after their words and things have gone. */
export function goneMediaDone(client: PostgreSqlClient, item: GoneMedia): Promise<boolean>;
export function goneMediaDone(
  client: PostgreSqlClient,
  page: readonly GoneMedia[],
): Promise<number>;
export async function goneMediaDone(
  client: PostgreSqlClient,
  input: GoneMedia | readonly GoneMedia[],
) {
  const page = "item" in input ? [input] : input;
  const { rows } = await withClientTransaction(client, {}, () =>
    client.query(
      `SELECT count(*)::integer AS done FROM jsonb_array_elements($1::jsonb) AS entry
        WHERE clockgrove.gone_media_done(entry->>'tenantId',entry->>'worldId',entry->>'item')`,
      [JSON.stringify(page)],
    ),
  );
  const done = (rows[0] as { done: number }).done;
  return "item" in input ? done === 1 : done;
}
