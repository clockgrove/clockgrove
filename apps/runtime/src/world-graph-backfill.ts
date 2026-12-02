import {
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  rebuildWorldGraph,
} from "@clockgrove/application";
import {
  type PostgreSqlClient,
  PostgreSqlJournalRangeSource,
  PostgreSqlWorldGraphBackfillStore,
  PostgreSqlWorldGraphStore,
  PostgreSqlWorldProvisioningStore,
  type WorldGraphBackfillScope,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";

// 4 worlds per run, as SNAPSHOT_SWEEP_LIMIT (cloudflare-entry.ts).
const BACKFILL_WORLD_LIMIT = 4;

// 5 pages of 2,000 events (REBUILD_PAGE, world-graph.ts) per world per run: 10,000 events.
const BACKFILL_MAX_PAGES = 5;

// No world starts once the run is 20 s old, as SNAPSHOT_SWEEP_START_DEADLINE_MS (cloudflare-entry.ts).
const BACKFILL_START_DEADLINE_MS = 20_000;

/**
 * Rebuilds the graph projection of worlds older than migration 0097 from their journals, a bounded
 * slice per world per run, each as its world's system principal, resuming from its stored cursor. A
 * failure of one world is counted and handed to `onFailure` with its scope, and the others still
 * run, unless the shared connection is gone; its attempt stamp from `graph_backfill_due` puts it
 * behind the others next run.
 */
export async function backfillWorldGraphs(
  client: PostgreSqlClient,
  options: {
    readonly limit?: number;
    readonly maxPages?: number;
    readonly startDeadlineMs?: number;
    readonly now?: () => number;
    readonly onFailure?: (scope: WorldGraphBackfillScope, error: unknown) => void;
  } = {},
): Promise<{ rebuilt: number; completed: number; failures: number; deferred: number }> {
  const now = options.now ?? Date.now;
  const deadline = options.startDeadlineMs ?? BACKFILL_START_DEADLINE_MS;
  const maxPages = options.maxPages ?? BACKFILL_MAX_PAGES;
  const backfills = new PostgreSqlWorldGraphBackfillStore(client);
  const shared = {
    birth: new PostgreSqlWorldProvisioningStore(client),
    decodeResource,
    store: new PostgreSqlWorldGraphStore(client),
  };
  const counts = { rebuilt: 0, completed: 0, failures: 0, deferred: 0 };
  const started = now();
  const due = await backfills.due(options.limit ?? BACKFILL_WORLD_LIMIT);
  for (const { authorization, scope, cursor } of due) {
    if (now() - started >= deadline) {
      counts.deferred += 1;
      continue;
    }
    const events = new JournalRangeReader(
      new PostgreSqlJournalRangeSource(client, authorization),
      JOURNAL_EVENT_REGISTRY,
    );
    try {
      const result = await rebuildWorldGraph(
        authorization,
        scope,
        { ...shared, events },
        { cursor, maxPages },
      );
      await backfills.checkpoint(authorization, scope, result.cursor, result.done);
      counts.rebuilt += 1;
      if (result.done) counts.completed += 1;
    } catch (error) {
      counts.failures += 1;
      options.onFailure?.(scope, error);
      await client.query("SELECT 1").catch(() => {
        throw error;
      });
    }
  }
  return counts;
}
