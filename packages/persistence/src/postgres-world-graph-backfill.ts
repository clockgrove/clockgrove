import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import {
  decodeOpaqueId,
  type PartitionId,
  PRIVACY_CATEGORIES,
  type TenantId,
  type TimelineId,
  type WorldId,
} from "@clockgrove/contracts";

import type { PostgreSqlClient } from "./postgres-transaction.js";
import { withClientTransaction } from "./postgres-transaction.js";

type Row = Readonly<Record<string, unknown>>;

export interface WorldGraphBackfillScope {
  readonly tenantId: TenantId;
  readonly worldId: WorldId;
  readonly timelineId: TimelineId;
  readonly partitions: readonly { readonly partitionId: PartitionId }[];
}

export interface DueWorldGraphBackfill {
  readonly authorization: RuntimeAuthorizationContext;
  readonly scope: WorldGraphBackfillScope;
  readonly cursor: Readonly<Record<string, string>>;
}

function text(row: Row, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new TypeError(`PostgreSQL returned a malformed ${key}`);
  return value;
}

function decodeCursor(value: unknown): Readonly<Record<string, string>> {
  const parsed = typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new TypeError("PostgreSQL returned a malformed rebuild_cursor");
  }
  const cursor: Record<string, string> = {};
  for (const [partitionId, next] of Object.entries(parsed)) {
    if (typeof next !== "string" || !/^[1-9][0-9]*$/.test(next)) {
      throw new TypeError("PostgreSQL returned a malformed rebuild_cursor");
    }
    cursor[decodeOpaqueId(partitionId, "PartitionId")] = next;
  }
  return cursor;
}

/** The legacy world-graph backfill queue of migration 0100. */
export class PostgreSqlWorldGraphBackfillStore {
  constructor(private readonly client: PostgreSqlClient) {}

  /**
   * Up to `limit` ready worlds whose graph backfill is pending, least recently attempted first; listing
   * them stamps each as attempted. Each comes with its world's system principal and a ceiling of
   * every privacy class: the rebuild reads every row of its partitions, since a row the ceiling hid
   * would be a sequence gap, and projects only the public ones, which its store writes as
   * `public_scene`.
   */
  async due(limit: number): Promise<readonly DueWorldGraphBackfill[]> {
    return withClientTransaction(this.client, {}, async () => {
      const result = await this.client.query(
        `SELECT tenant_id, world_id, timeline_id, principal_id, rebuild_cursor, partition_ids
           FROM clockgrove.graph_backfill_due($1::integer)`,
        [limit],
      );
      return result.rows.map((value) => {
        const row = value as Row;
        const tenantId = decodeOpaqueId(text(row, "tenant_id"), "TenantId");
        const partitionIds = row.partition_ids;
        if (!Array.isArray(partitionIds)) {
          throw new TypeError("PostgreSQL returned a malformed partition_ids");
        }
        return {
          authorization: {
            tenantId,
            principalId: decodeOpaqueId(text(row, "principal_id"), "PrincipalId"),
            privacyCeiling: { version: 1, allowedCategories: [...PRIVACY_CATEGORIES] },
          },
          scope: {
            tenantId,
            worldId: decodeOpaqueId(text(row, "world_id"), "WorldId"),
            timelineId: decodeOpaqueId(text(row, "timeline_id"), "TimelineId"),
            partitions: partitionIds.map((partitionId: unknown) => {
              if (typeof partitionId !== "string") {
                throw new TypeError("PostgreSQL returned a malformed partition_ids");
              }
              return { partitionId: decodeOpaqueId(partitionId, "PartitionId") };
            }),
          },
          cursor: decodeCursor(row.rebuild_cursor),
        };
      });
    });
  }

  /** Stores the world's rebuild cursor, and marks it done; whether a pending backfill changed. */
  async checkpoint(
    authorization: RuntimeAuthorizationContext,
    scope: Pick<WorldGraphBackfillScope, "tenantId" | "worldId" | "timelineId">,
    cursor: Readonly<Record<string, string>>,
    done: boolean,
  ): Promise<boolean> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        `SELECT clockgrove.graph_backfill_checkpoint($1, $2, $3, $4::jsonb, $5::boolean) AS changed`,
        [scope.tenantId, scope.worldId, scope.timelineId, JSON.stringify(cursor), done],
      );
      return (result.rows[0] as Row | undefined)?.changed === true;
    });
  }
}
