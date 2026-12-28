import {
  AuthorizationRefusedError,
  type RuntimeAuthorizationContext,
} from "@clockgrove/application";
import type { BrowserScope } from "@clockgrove/contracts";
import type { GameHintLevel } from "@clockgrove/domain";
import type { RefereeVisitor } from "./postgres-referee.js";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

interface HintRead {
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
  return withClientTransaction(client, { authorization }, async () => {
    await client.query(
      "SELECT clockgrove.record_hint($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)",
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
    );
  });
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
    const history = rows.slice(0, 50);
    return {
      history,
      ...(rows.length > history.length && {
        earlier: (history.at(-1) as { position: string }).position,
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

/** Check only this player's committed facts, through the same head as the hint. */
export function nextHintLevel(
  read: HintRead,
  gameId: string,
  progress: HintProgress,
  time: bigint,
) {
  const { client, authorization } = read;
  return withClientTransaction(client, { authorization }, async (): Promise<GameHintLevel> => {
    const { rows } = await client.query(
      `SELECT strength FROM clockgrove.previous_hint($1,$2,$3,$4,$5,$6,$7,$8) h
       WHERE h.progress->'observations' @> $9::jsonb
         AND h.progress->>'partition'=$4
         AND NOT EXISTS (
           SELECT FROM clockgrove.events e
           WHERE h.progress ? 'step' AND (tenant_id,world_id,timeline_id,partition_id,space_id)=($1,$2,$3,$4,$5)
             AND principal_id=clockgrove.runtime_principal_id()
             AND attribution->>'personaId'=$7
             AND partition_sequence>(h.progress->>'head')::bigint AND partition_sequence<=$10
             AND event_type=h.progress#>>'{step,event}'
             AND payload @> (h.progress#>'{step,payload}')
             AND coalesce((h.progress#>>'{step,until}')::numeric,0)<=$11
         )`,
      [...identity(read), gameId, progress.observations, progress.head, time.toString()],
    );
    const last = (rows[0] as { strength: GameHintLevel } | undefined)?.strength;
    return last === undefined ? "nudge" : last === "nudge" ? "pointer" : "answer";
  });
}
