import {
  AuthorizationRefusedError,
  type RuntimeAuthorizationContext,
} from "@clockgrove/application";
import type { BrowserScope } from "@clockgrove/contracts";
import type { GameHintLevel } from "@clockgrove/domain";
import type { RefereeVisitor } from "./postgres-referee.js";
import {
  authorizedRead,
  type PostgreSqlClient,
  withClientTransaction,
} from "./postgres-transaction.js";

import { withVisitorEvidence } from "./postgres-visitors.js";

interface HintRead {
  hint?: { activity?: { played: boolean } | undefined } | undefined;
  client: PostgreSqlClient;
  authorization: RuntimeAuthorizationContext;
  visitor: RefereeVisitor;
}
function identity({ authorization, visitor: v }: HintRead) {
  return [
    authorization.tenantId,
    v.worldId,
    v.timelineId,
    v.partitionId,
    v.spaceId,
    v.worldMembershipId,
    v.personaId,
  ];
}

export interface HintClaim {
  screen: string;
  ticket: string;
}

/** Commit the unique screen claim and any referee ceiling before sending. */
export function claimHint(read: HintRead, claim: HintClaim, charge?: number) {
  const { client, authorization } = read;
  if (
    charge !== undefined &&
    (authorization.callerKind !== "person" ||
      authorization.authentication?.method !== "issuer-token" ||
      !Number.isSafeInteger(charge) ||
      charge < 1)
  )
    return "unavailable";
  return withClientTransaction(client, { authorization }, async () => {
    const { rows } = await client.query(
      "SELECT clockgrove.claim_hint($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS ruling",
      [...identity(read), claim.screen, claim.ticket, charge ?? null],
    );
    const ruling = (rows[0] as { ruling: string }).ruling;
    return ruling;
  });
}

/** Publish a completed decision atomically with the exact reply. */
export function recordHint(
  read: HintRead,
  entry: {
    gameId?: string | undefined;
    level?: GameHintLevel | undefined;
    text: string;
    cost: number;
    outcome: "given" | "quoted" | "withheld" | "refused";
    ruling: string;
    progress?: HintProgress;
  },
  claim?: HintClaim,
) {
  const { client, authorization } = read;
  const mark = entry.outcome !== "refused" && read.hint?.activity;
  return authorizedRead(
    client,
    authorization,
    `SELECT saved.record_hint${mark ? ", CASE WHEN saved.record_hint THEN clockgrove.mark_world_played(caller.tenant,$2,NULL) END AS played" : ""}
        FROM (SELECT clockgrove.record_hint($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
          WHERE caller.tenant=$1 OFFSET 0) saved`,
    [
      ...identity(read),
      entry.gameId ?? null,
      entry.level ?? null,
      entry.text,
      entry.cost,
      entry.outcome,
      entry.ruling,
      claim?.screen ?? null,
      claim?.ticket ?? null,
      entry.progress ?? null,
    ],
  ).then(({ rows }) => {
    if ((rows[0] as { record_hint: boolean })?.record_hint !== true)
      throw Object.assign(new Error("hint refused"), { code: "42501" });
    if (mark) mark.played = true;
  });
}

// Keep the precise screen ruling alongside its model outcome, including on reuse.
function hintModelStatus(ruling: string) {
  switch (ruling) {
    case "cleared":
      return "picked";
    case "known":
    case "unknown-name":
    case "referee-off":
      return "off";
    case "referee-budget":
    case "usage_budget_exhausted":
      return "budget";
    case "invalid":
    case "spoiler":
    case "uncertain":
      return "invalid";
    case "failed":
    case "pending":
    case "unavailable":
    case "referee-unavailable":
      return "unavailable";
    default:
      // The exact cause the world's mode, budgets or admission hook refused the check for.
      return /^(usage_|world_mode_)/u.test(ruling) ? "unavailable" : "not-asked";
  }
}

/** The database applies the caller's current membership and owner visibility. */
export function hintHistory(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: BrowserScope,
  membership: string | undefined,
  persona: string | undefined,
  before?: string,
) {
  if (!membership || !persona)
    throw new AuthorizationRefusedError("Hint history requires membership.");
  return withClientTransaction(client, { authorization }, async () => {
    const { rows } = await client.query(
      "SELECT * FROM clockgrove.hint_history($1,$2,$3,$4,$5,$6,$7)",
      [
        authorization.tenantId,
        scope.worldId,
        scope.timelineId,
        scope.spaceId,
        membership,
        persona,
        before ?? null,
      ],
    );
    // SQL reads one beyond the 50-entry page to distinguish the last page.
    const page = rows.slice(0, 50) as { position: string; ruling: string | null }[];
    const history = page.map(({ ruling, ...row }) => ({
      ...row,
      ...(ruling !== null && { ruling, modelStatus: hintModelStatus(ruling) }),
    }));
    return {
      history,
      ...(rows.length > history.length && {
        earlier: page.at(-1)!.position,
      }),
    };
  });
}

export interface HintProgress {
  observations: {
    awarded: readonly string[];
    visible: string[];
    found: string[];
    places: string[];
    visibleWays: { from: string; exit: string }[];
    ways: { from: string; exit: string }[];
  };
  partition: string;
  head: string;
  step?: { event: string; payload: object; until?: string };
}

type Observations = HintProgress["observations"];
type Departure = { from: string; handles: string[]; exits: string[] };

/** Keep the cumulative view separate from the current scene used for screening. */
function remember(
  current: Observations,
  previous: Observations | undefined,
  departures: Departure[],
) {
  const handles = new Set(previous?.visible);
  const ways = new Map<string, Observations["visibleWays"][number]>();
  function rememberWay(way: Observations["visibleWays"][number]) {
    ways.set(JSON.stringify([way.from, way.exit]), way);
  }
  for (const way of previous?.visibleWays ?? []) rememberWay(way);
  const before = handles.size + ways.size;
  for (const { from, handles: seen, exits } of departures) {
    for (const handle of seen) handles.add(handle);
    for (const exit of exits) rememberWay({ from, exit });
  }
  for (const handle of current.visible) handles.add(handle);
  for (const way of current.visibleWays) rememberWay(way);
  current.visible = [...handles];
  current.visibleWays = [...ways.values()];
  return handles.size + ways.size > before;
}

/** Fill the progress snapshot even for explicit levels, through the same head as the hint. */
export function nextHintLevel(
  read: HintRead,
  gameId: string,
  progress: HintProgress,
  time: bigint,
) {
  const { client, authorization } = read;
  return withClientTransaction(client, { authorization }, async (): Promise<GameHintLevel> => {
    const { rows } = await withVisitorEvidence(client, authorization, () =>
      client.query(
        `WITH prior AS (
         SELECT strength,progress FROM clockgrove.previous_hint($1,$2,$3,$4,$5,$6,$7,$8)
         WHERE progress->>'partition'=$4
       )
       SELECT h.progress->'observations' AS previous,
         CASE WHEN h.progress->'observations' @> $9::jsonb AND NOT facts.followed THEN h.strength END AS last,
         facts.departures
       FROM (VALUES (1)) AS seed(n) LEFT JOIN prior h ON true
       CROSS JOIN LATERAL (
         SELECT coalesce(bool_or(event_type=h.progress#>>'{step,event}'
           AND payload @> (h.progress#>'{step,payload}')
           AND coalesce((h.progress#>>'{step,until}')::numeric,0)<=$11),false) AS followed,
           coalesce(jsonb_agg(DISTINCT payload) FILTER (WHERE event_type='visitor.sense'
             AND payload->>'kind'='departure-view'),'[]') AS departures
         FROM clockgrove.events
         WHERE (tenant_id,world_id,timeline_id,partition_id,space_id)=($1,$2,$3,$4,$5)
           AND principal_id=clockgrove.runtime_principal_id()
           AND attribution->>'personaId'=$7
           AND partition_sequence>coalesce((h.progress->>'head')::bigint,0) AND partition_sequence<=$10
           AND (event_type='visitor.sense' OR event_type=h.progress#>>'{step,event}')
       ) facts`,
        [...identity(read), gameId, progress.observations, progress.head, time.toString()],
      ),
    );
    const { last, previous, departures } = rows[0] as {
      last: GameHintLevel | null;
      previous: Observations | null;
      departures: Departure[];
    };
    const discovered = remember(progress.observations, previous ?? undefined, departures);
    return discovered || !last ? "nudge" : last === "nudge" ? "pointer" : "answer";
  });
}
