import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import { decodeBrowserScope, decodeCanonicalNode, decodeOpaqueId } from "@clockgrove/contracts";
import type { GamesState } from "@clockgrove/domain";
import { z } from "@clockgrove/model-gateway";
import { type PostgreSqlClient, withClientTransaction } from "@clockgrove/persistence";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { assertIdLengths } from "./inspector.js";
import { modelCallsSql } from "./model-costs.js";

export const ownerEventPoint = z.strictObject({
  at: z.int().nonnegative(),
  position: z.string().regex(/^(0|[1-9][0-9]{0,18})$/u),
});
const ownerEventFilter = z
  .strictObject({
    kind: z.enum(["started", "won", "ended", "idle"]),
    idleMs: z.int().positive().optional(),
    after: ownerEventPoint.nullable(),
  })
  .refine(({ kind, idleMs }) => (kind === "idle") === (idleMs !== undefined));

const query = z.strictObject({
  version: z.literal(1),
  tenantId: z.string(),
  worldId: z.string(),
  timelineId: z.string(),
  spaceId: z.string(),
  limit: z.number().int().min(1).max(100).default(50),
  event: ownerEventFilter.optional(),
  cursor: z
    .strictObject({ lastPlayedAtMs: z.number().int().nonnegative(), worldId: z.string() })
    .optional(),
});

export function decodeOwnerWorldQuery(value: unknown) {
  const { version: _version, limit, cursor, event, ...ids } = query.parse(value);
  const scope = decodeBrowserScope(ids);
  assertIdLengths([
    ...Object.values(scope),
    ...(cursor ? [decodeOpaqueId(cursor.worldId, "WorldId")] : []),
  ]);
  if (cursor && event) throw new TypeError("Only one cursor may be supplied");
  return { scope, limit, cursor, event, ownerWorlds: true };
}
export type OwnerWorldQuery = ReturnType<typeof decodeOwnerWorldQuery>;
export type OwnerWorldPage = Awaited<ReturnType<typeof queryOwnerWorlds>>;

interface Row {
  world_id: string;
  timeline_id: string;
  started_ms: string;
  played_ms: string;
  alias: string;
  games: unknown[];
  known: string;
  unknown_calls: string;
  reported: string;
  reported_unknown: string;
  reported_calls: string;
}

function status(states: unknown[]) {
  for (const state of states) {
    const games = decodeCanonicalNode(state) as GamesState;
    if (games.over === undefined) continue;
    const ending = games.ended.find((game) => game.gameId === games.over);
    return ending?.players.some(
      (player) => player.principalId !== "game-character" && player.result === "win",
    )
      ? "won"
      : "ended";
  }
  return "playing";
}

function quantity(value: string) {
  return Number.isSafeInteger(Number(value)) ? Number(value) : value;
}

export async function queryOwnerWorlds(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  { scope, cursor, limit, event }: OwnerWorldQuery,
) {
  const { tenantId, worldId, timelineId, spaceId } = scope;
  if (event) {
    const { rows } = await withClientTransaction(client, { authorization }, () =>
      client.query("SELECT * FROM clockgrove.owner_event_page($1,$2,$3,$4,$5,$6,$7,$8,$9)", [
        tenantId,
        worldId,
        timelineId,
        spaceId,
        event.kind,
        event.idleMs ?? 0,
        event.after?.at ?? null,
        event.after?.position ?? null,
        limit + 1,
      ]),
    );
    const points = (
      rows as { child: string; line: string; happened: string; checkpoint: string; seq: string }[]
    )
      .slice(0, limit)
      .map((row) => ({
        scope: { ...scope, worldId: row.child, timelineId: row.line },
        happened: Number(row.happened),
        point: { at: Number(row.checkpoint), position: String(row.seq) },
      }));
    return {
      events: event.after ? points : [],
      next: points.at(-1)?.point ?? event.after,
      hasMore: rows.length > limit,
    };
  }
  const { rows } = await withClientTransaction(client, { authorization }, () =>
    client.query(
      `WITH page AS MATERIALIZED (
       SELECT * FROM clockgrove.owner_worlds($1,$2,$3,$4,$5,$6,$7)
     )
     SELECT child.*, totals.*, ARRAY(
       SELECT games FROM clockgrove.partition_states p
       CROSS JOIN LATERAL jsonb_path_query(p.document,
         'strict $[1][*] ? (@[0] == "header")[1][1][*]
           ? (@[0] == "state")[1][1][*] ? (@[0] == "games")[1]') g(games)
       WHERE p.tenant_id=$1 AND p.world_id=child.world_id AND p.timeline_id=child.timeline_id
     ) AS games
     FROM page child CROSS JOIN LATERAL (
       ${modelCallsSql("page")}
       , combined AS (
         SELECT cost, false AS app FROM calls
         UNION ALL
         SELECT round((item->>'costUsd')::numeric * 1000000), true
         FROM clockgrove.living_reports r CROSS JOIN LATERAL jsonb_array_elements(r.receipt->'modelCalls') item
         WHERE r.tenant_id=$1 AND r.world_id=child.world_id AND r.timeline_id=child.timeline_id
       )
       SELECT coalesce(sum(cost),0)::text AS known,
         count(*) FILTER (WHERE cost IS NULL)::text AS unknown_calls,
         coalesce(sum(cost) FILTER (WHERE app),0)::text AS reported,
         count(*) FILTER (WHERE app AND cost IS NULL)::text AS reported_unknown,
         count(*) FILTER (WHERE app)::text AS reported_calls FROM combined
     ) totals
     ORDER BY played_ms DESC, world_id COLLATE "C" DESC`,
      [
        tenantId,
        worldId,
        timelineId,
        spaceId,
        cursor?.lastPlayedAtMs ?? null,
        cursor?.worldId ?? null,
        limit + 1,
      ],
    ),
  );
  const worlds = (rows as Row[]).slice(0, limit).map((row) => ({
    scope: { ...scope, worldId: row.world_id, timelineId: row.timeline_id },
    startedAtMs: Number(row.started_ms),
    lastPlayedAtMs: Number(row.played_ms),
    status: status(row.games),
    playerPseudonym: [0, 4, 8, 12]
      .map(
        (offset) =>
          wordlist[Number.parseInt(row.alias.slice(offset, offset + 4), 16) % wordlist.length],
      )
      .join(" "),
    cost: {
      knownCostMicrousd: quantity(row.known),
      unknownCalls: quantity(row.unknown_calls),
      ...(row.reported_calls !== "0" && {
        clientReports: {
          calls: quantity(row.reported_calls),
          knownCostMicrousd: quantity(row.reported),
          unknownCalls: quantity(row.reported_unknown),
        },
      }),
    },
  }));
  const last = worlds.at(-1);
  return {
    worlds,
    nextCursor:
      last && rows.length > limit
        ? { lastPlayedAtMs: last.lastPlayedAtMs, worldId: last.scope.worldId }
        : null,
  };
}
