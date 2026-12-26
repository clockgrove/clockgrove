import { decodeOpaqueId } from "@clockgrove/contracts";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

export interface MediaSearchItem {
  readonly thing: string;
  readonly room: string;
  readonly moved: boolean;
  readonly published: boolean;
  readonly words: string | null;
  readonly times: readonly (readonly [number, number, number])[] | null;
  readonly kind: "photo" | "sound" | null;
}

export function mediaSearchBatch(tenant: string, world: string) {
  const ticket = crypto.randomUUID();
  const authorization = {
    tenantId: decodeOpaqueId(tenant, "TenantId"),
    principalId: decodeOpaqueId(`system:world:${world}`, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: ["public_scene"] } as const,
  };
  const key = [tenant, world, ticket];
  return {
    async due(client: PostgreSqlClient, limit: number) {
      const { rows } = await withClientTransaction(client, { authorization }, () =>
        client.query(
          `SELECT thing_id AS thing, room_id AS room, moved,
 published_once AS published, words, times, media_kind AS kind FROM clockgrove.media_search_due($1,$2,$3,$4)`,
          [...key, limit],
        ),
      );
      return rows as unknown as readonly MediaSearchItem[];
    },
    async checked(
      client: PostgreSqlClient,
      row: MediaSearchItem,
      result: "held" | "missing" | "removed" | "pending",
    ) {
      await withClientTransaction(client, { authorization }, () =>
        client.query("SELECT clockgrove.media_search_checked($1,$2,$3,$4,$5,$6)", [
          ...key,
          row.thing,
          result,
          row.room,
        ]),
      );
    },
  };
}
