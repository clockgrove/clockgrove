import {
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  type RuntimeAuthorizationContext,
  replayBirth,
  snapshotCompatibility,
  type WorldPartitionScope,
} from "@clockgrove/application";

import { FLASHBACK_BOUNDS } from "@clockgrove/contracts";
import {
  historySnapshotSql,
  listedSnapshot,
  listedSnapshotSql,
  mutedPlayers,
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlJournalRangeSource,
  PostgreSqlWorldProvisioningStore,
  stayListeners,
  withClientTransaction,
  withdrawnThings,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { OPEN_WITHIN_S } from "./player-media.js";

type Facts = Awaited<
  ReturnType<import("@clockgrove/persistence").PostgreSqlWorldOwnerReader["installedFacts"]>
>;
export interface SceneInputs {
  readonly listener: Awaited<ReturnType<typeof stayListeners>>;
  readonly muted: ReadonlySet<string>;
  readonly withdrawn: ReadonlySet<string>;
  readonly facts: Facts;
}

export async function sceneInputs(
  client: PostgreSqlClient,
  context: import("@clockgrove/contracts/trusted").TrustedExecutionContext,
  scope: Parameters<typeof stayListeners>[2],
  bodies: Parameters<typeof stayListeners>[3],
  facts: Facts,
): Promise<SceneInputs> {
  const listener = await stayListeners(client, context, scope, bodies);
  const muted = await mutedPlayers(client, context);
  const withdrawn = await withdrawnThings(client, context, scope);
  return { listener, muted, withdrawn, facts };
}

type Range = { partitionId: WorldPartitionScope["partitionId"]; after: bigint; through: bigint };

/** Keep disjoint visits separate. The same checkpoint and journal rows may
 * support many glances, each with its own replay budget and visibility fold. */
export async function stayHistory(
  client: PostgreSqlClient,
  caller: RuntimeAuthorizationContext,
  scope: Omit<WorldPartitionScope, "partitionId">,
  pack: string,
  ranges: Range[],
  budget?: bigint,
  artifacts?: import("@clockgrove/application").ArtifactStore,
) {
  const authorization =
    caller.privacyCeiling.allowedCategories.length === 1 &&
    caller.privacyCeiling.allowedCategories.includes("public_scene")
      ? caller
      : {
          tenantId: caller.tenantId,
          principalId: caller.principalId,
          privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
        };
  const key = (id: string, after: bigint) => JSON.stringify([id, String(after)]);
  const unique = new Map<string, Range>();
  for (const range of ranges) {
    const id = key(range.partitionId, range.after);
    if ((unique.get(id)?.through ?? -1n) < range.through) unique.set(id, range);
  }
  const visits = [...unique.values()];
  const args = [scope.tenantId, scope.worldId, scope.timelineId];
  const bucket = artifacts instanceof PostgreSqlArtifactStore ? artifacts : undefined;
  const { rows } = await withClientTransaction(client, { authorization }, () =>
    client.query(
      `SELECT c.n,checkpoint.* FROM jsonb_to_recordset($4) AS c(n int,id text,start_at bigint,compatible jsonb)
      JOIN clockgrove.timeline_partitions head ON (head.tenant_id,head.world_id,head.timeline_id,head.partition_id)=($1,$2,$3,c.id)
      ${bucket ? historySnapshotSql : listedSnapshotSql}`,
      [
        ...args,
        JSON.stringify(
          visits.map(({ partitionId, after }, n) => ({
            n,
            id: partitionId,
            start_at: String(after),
            compatible: snapshotCompatibility(pack),
          })),
        ),
      ],
    ),
  );
  const starts = new Map<string, Awaited<ReturnType<typeof listedSnapshot>>>();
  const origins = new Map<string, Awaited<ReturnType<typeof listedSnapshot>>>();
  const birth = new PostgreSqlWorldProvisioningStore(client);
  let seed: ReturnType<typeof birth.readBirth> | undefined;
  const checkpoints = rows as {
    n: number;
    ref: unknown;
    artifact_id: string;
    in_bucket: boolean;
  }[];
  const blobs = await bucket?.snapshotBlobs(authorization, [
    ...new Set(checkpoints.filter((c) => c.in_bucket).map((c) => c.artifact_id)),
  ]);
  const checked = new Map<string, Awaited<ReturnType<typeof listedSnapshot>>>();
  for (const row of checkpoints) {
    const { partitionId, after } = visits[row.n]!;
    const checkpoint = JSON.stringify(row.ref);
    let start = row.ref ? checked.get(checkpoint) : origins.get(partitionId);
    if (row.ref && !start) {
      start = await listedSnapshot(
        row.in_bucket ? { ...row, inline_content: blobs?.get(row.artifact_id) } : row,
        pack,
      );
      checked.set(checkpoint, start);
    }
    if (!start) {
      seed ??= birth.readBirth({
        authorization,
        worldId: scope.worldId,
        timelineId: scope.timelineId,
      });
      const stored = await seed;
      const { state } = await replayBirth(
        authorization,
        { ...scope, partitionId },
        {
          birth: { readBirth: async () => stored },
          decodeResource,
          events: new JournalRangeReader(
            new PostgreSqlJournalRangeSource(client, authorization),
            JOURNAL_EVENT_REGISTRY,
          ),
        },
      );
      start = { state, sequence: 0n };
      origins.set(partitionId, start);
    }
    starts.set(key(partitionId, after), start);
  }
  // Coalesce overlapping checkpoint runs before counting page capacity.
  const intervals = new Map<string, { partitionId: string; from: bigint; to: bigint }[]>();
  for (const { partitionId, after, through } of visits) {
    const start = starts.get(key(partitionId, after));
    if (!start) throw new Error("Missing stay history");
    if (through <= start.sequence || (budget !== undefined && through - start.sequence > budget))
      continue;
    const ranges = intervals.get(partitionId) ?? [];
    ranges.push({ partitionId, from: start.sequence + 1n, to: through });
    intervals.set(partitionId, ranges);
  }
  const bounds = [...intervals.values()].flatMap((ranges) => {
    const merged: typeof ranges = [];
    for (const range of ranges.sort((a, b) => Number(a.from - b.from))) {
      const last = merged.at(-1);
      if (!last || last.to + 1n < range.from) merged.push(range);
      else if (range.to > last.to) last.to = range.to;
    }
    return merged;
  });
  const source = new PostgreSqlJournalRangeSource(client, authorization);
  // Retain just one catch-up page. Small visits and glances share its spare
  // capacity. A long stretch advances only when the scene fold asks for it.
  // A completed range must not displace later ranges on every subsequent page.
  const pending = new Set(bounds);
  let loaded: typeof bounds = [];
  let page: Awaited<ReturnType<typeof source.visitorPages>> | undefined;
  return (partitionId: string, after: bigint) => {
    const start = starts.get(key(partitionId, after));
    if (!start) throw new Error("Missing stay history");
    return {
      ...start,
      get media() {
        return page?.media;
      },
      async read(from: bigint, to: bigint) {
        if (
          !page ||
          !loaded.some((r) => r.partitionId === partitionId && r.from <= from && r.to >= to)
        ) {
          const limit = BigInt(FLASHBACK_BOUNDS.catchUpEvents);
          const current = bounds.find(
            (r) => r.partitionId === partitionId && r.from <= from && r.to >= to,
          );
          if (current) pending.delete(current);
          const first =
            current && current.to - current.from < limit ? current : { partitionId, from, to };
          loaded = [first];
          let left = limit - (first.to - first.from + 1n);
          for (const range of pending) {
            if (!left) break;
            const count = range.to - range.from + 1n;
            if (count <= left) {
              pending.delete(range);
              loaded.push(range);
              left -= count;
            }
          }
          page = undefined;
          page = await source.visitorPages(scope, loaded, OPEN_WITHIN_S);
        }
        const found = page.events.get(partitionId);
        const bytes: Uint8Array[] = [];
        if (found)
          for (let n = from; n <= to; n++) {
            const row = found.get(n);
            if (row) bytes.push(row);
          }
        return bytes;
      },
    };
  };
}
export type StayHistory = ReturnType<Awaited<ReturnType<typeof stayHistory>>>;
