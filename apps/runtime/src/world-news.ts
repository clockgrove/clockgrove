// A player's agreement to be told of news in a world (issue 2210), under the rules private games use
// (private-game-news.ts). It is kept beside the world (db/schema/29_member_news.sql), never in its
// journal, and every call here is for the caller's own agreement. docs/protocols/world-news.md.

import { evaluateDeliveryPolicy, type RuntimeAuthorizationContext } from "@clockgrove/application";
import {
  ContractDecodeError,
  type DeliveryDecision,
  decodeObservationRequest,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { PERCEPTION_POLICY_TYPE, sha256Hex } from "@clockgrove/kernel";
import { z } from "@clockgrove/model-gateway";
import {
  type PostgreSqlClient,
  PostgreSqlWorldOwnerReader,
  readTimelineClockPolicy,
  withClientTransaction,
} from "@clockgrove/persistence";
import { nowDate } from "./clock.js";
import {
  changedNews,
  type NewsAgreement,
  type NewsChange,
  NO_NEWS,
  newsConsent,
  parseNewsChange,
} from "./private-game-news.js";
import type { RuntimeScope } from "./types.js";
import { type NewsCall, openNewsAddress } from "./visitor-news.js";
import { listed } from "./visitor-webhooks.js";
import { behaviorPolicyOf, visitorPolicyOf } from "./visitors.js";
import { WorldCatchingUpError, worldAuthorization } from "./world-commands.js";
import {
  LONGEST_FRESH_HOURS,
  type NewsByKind,
  offeredWorldNews,
  staleAt,
  WORLD_NEWS_KINDS,
  type WorldNewsKind,
  type WorldNewsRules,
} from "./world-news-kinds.js";

const residents = z.object({
  type: z.literal(PERCEPTION_POLICY_TYPE),
  actors: z.array(z.string()).min(1),
});

/**
 * The rules of the world `policies` are installed in; `forOne`, it was started for its keeper alone; `kept`, it is
 * a private world.
 */
export function worldNewsRules(
  policies: readonly unknown[],
  forOne: boolean,
  play: boolean,
  kept: boolean,
): WorldNewsRules {
  const policy = visitorPolicyOf(policies);
  const others = policy !== undefined && !forOne && (policy.maximumPlayers ?? Infinity) > 1;
  return {
    games: !!policy?.games?.length,
    turns:
      policy?.games?.some((game) => game.turns?.phases.some(({ rule }) => rule !== "free")) ??
      false,
    asks: (play || kept) && others,
    others,
    residents: policies.some((value) => residents.safeParse(value).success),
    lapses:
      policy !== undefined &&
      (policy.commons?.claims?.lapse ?? behaviorPolicyOf(policies)?.plots?.claims?.lapse) !==
        undefined,
  };
}

/** A member's agreement as it is kept: `version` counts its changes, and 0 is none ever made. */
export interface KeptNews {
  readonly version: number;
  readonly agreement: NewsAgreement;
  /** Signals sent or waiting. */
  readonly used: number;
}

/** A decision kept for one event, and the agreement's version when it was first asked about. */
interface KeptSignal {
  readonly version: number;
  readonly decision: DeliveryDecision;
}

/**
 * Whether a member may be told now of the event `eventId`, news of `kind` from `happenedAt`; `held` is what was kept
 * for it before. The engine's delivery policy decides, reading their agreement as its consent.
 * `keep` is what to keep for the event, if anything changed. `handle` comes only with an approval
 * under the agreement as it stands.
 */
function decideNews(
  { version, agreement, used }: KeptNews,
  held: KeptSignal | undefined,
  kind: WorldNewsKind,
  eventId: string,
  happenedAt: Date,
  now: Date,
): {
  readonly answer: DeliveryDecision & {
    readonly disposition: "recorded" | "deduplicated";
    readonly handle: string | null;
  };
  readonly keep?: KeptSignal;
} {
  const asked = held?.version ?? version;
  const handleFor = ({ status }: DeliveryDecision) =>
    status === "approved" && asked === version ? agreement.handle : null;
  if (held && held.decision.status !== "delayed")
    return {
      answer: { ...held.decision, disposition: "deduplicated", handle: handleFor(held.decision) },
    };
  let decision = evaluateDeliveryPolicy(
    {
      policyVersion: "delivery-policy-v1",
      reason: { kind: "subscription", id: eventId },
      consentVersion: asked,
      urgency: "normal",
      quietHoursBehavior: "delay",
    },
    version ? newsConsent(agreement, kind, version, used) : undefined,
    now,
  );
  if (decision.status !== "rejected") {
    if (now.getTime() >= staleAt(kind, happenedAt))
      decision = { ...decision, status: "rejected", reason: "stale" };
    else if (!held && used >= agreement.limit)
      decision = { ...decision, status: "rejected", reason: "budget_exhausted" };
  }
  return {
    answer: { ...decision, disposition: "recorded", handle: handleFor(decision) },
    ...((held || decision.status !== "rejected") && { keep: { version: asked, decision } }),
  };
}

/** Whether a signal already approved may still be sent now, under the agreement as it now stands. */
export function mayStillSend(
  { version, agreement, used }: KeptNews,
  kind: WorldNewsKind,
  happenedAt: Date,
  now: Date,
): "send" | "wait" | "drop" {
  if (now.getTime() >= staleAt(kind, happenedAt)) return "drop";
  const { status } = evaluateDeliveryPolicy(
    {
      policyVersion: "delivery-policy-v1",
      reason: { kind: "subscription", id: kind },
      consentVersion: version,
      urgency: "normal",
      quietHoursBehavior: "delay",
    },
    newsConsent(agreement, kind, version, used),
    now,
  );
  return status === "approved" ? "send" : status === "delayed" ? "wait" : "drop";
}

type WithClient = <T>(operation: (client: PostgreSqlClient) => Promise<T>) => Promise<T>;
type Held = KeptNews & { readonly forOne: boolean; readonly kept: boolean };

/** The caller's agreement, held until the transaction ends; undefined when they are no member. */
export async function holdNews(
  client: PostgreSqlClient,
  scope: readonly string[],
  opening: boolean,
): Promise<Held | undefined> {
  const { rows } = await client.query(
    `SELECT version, agreement, used, for_one AS "forOne", kept FROM clockgrove.hold_member_news($1, $2, $3, $4)`,
    [...scope, opening],
  );
  const [row] = rows as (Omit<Held, "agreement"> & {
    agreement: NewsAgreement | null;
  })[];
  return row && { ...row, agreement: row.agreement ?? NO_NEWS };
}

/** What the deployment gives a storyteller's registrations. */
export interface NewsRegistering {
  readonly keys: NewsCall["keys"];
  readonly clientOrigins: ReadonlySet<string>;
  /** The caller is here: a private world that rests lives on, as when they come to play. */
  readonly arrive: (scope: RuntimeScope, context: TrustedExecutionContext) => Promise<void>;
}

export function worldNews(
  withClient: WithClient,
  policiesOf: (
    scope: RuntimeScope,
    context: TrustedExecutionContext,
  ) => Promise<readonly unknown[]>,
  { keys, clientOrigins, arrive }: NewsRegistering,
) {
  // Its clock then keeps itself awake for what they agreed to (`unattended`).
  const wake = (scope: RuntimeScope, context: TrustedExecutionContext) =>
    arrive(scope, context).catch((error: unknown) => {
      if (!(error instanceof WorldCatchingUpError)) throw error;
    });
  return {
    /** The caller's own agreement, after `change` when given, or the plain reason it cannot be made. */
    async agree(scope: RuntimeScope, context: TrustedExecutionContext, change?: NewsChange) {
      const policies = await policiesOf(scope, context);
      const authorization = worldAuthorization(context);
      const { tenantId, worldId, timelineId } = scope;
      const at = [tenantId, worldId, timelineId];
      const answer = await withClient(async (client) => {
        const { partitionId } = await new PostgreSqlWorldOwnerReader(client).route(
          authorization,
          scope,
        );
        return withClientTransaction(client, { authorization }, async () => {
          const held = await holdNews(client, at, change !== undefined);
          if (held === undefined) return undefined;
          const { forOne, kept } = held;
          let { used } = held;
          const clock = await readTimelineClockPolicy(client, {
            tenantId,
            timelineId,
            partitionId,
          });
          const offered = offeredWorldNews(
            worldNewsRules(policies, forOne, clock.time === "play", kept),
          );
          let { agreement } = held;
          if (change) {
            const next = changedNews(agreement, change, offered, used, "world");
            if (typeof next === "string") return next;
            agreement = next;
            await client.query("SELECT clockgrove.keep_member_news($1, $2, $3, $4::jsonb)", [
              ...at,
              JSON.stringify(agreement),
            ]);
            // Turning it off lets go of the signals that waited.
            used = (await holdNews(client, at, false))?.used ?? used;
          }
          return {
            ...agreement,
            used,
            offered: offered.map((kind) => ({
              kind,
              description: WORLD_NEWS_KINDS[kind].description,
              staleAfterHours: WORLD_NEWS_KINDS[kind].staleAfterHours,
            })),
          };
        });
      });
      if (change && typeof answer === "object") await wake(scope, context);
      return answer;
    },
    /**
     * Keeps the sealed address `register` for the caller, or ends the registration `end`. With neither
     * it only answers that they may have one, which reaching it shows.
     */
    async address(
      scope: RuntimeScope,
      context: TrustedExecutionContext,
      { register, end }: { readonly register?: string; readonly end?: string },
    ): Promise<"may" | "registered" | "ended" | "none" | "full" | "refused"> {
      const at = [scope.tenantId, scope.worldId, scope.timelineId];
      const authorization = worldAuthorization(context);
      const ask = (sql: string, values: readonly unknown[]) =>
        withClient((client) =>
          withClientTransaction(client, { authorization }, async () => {
            const { rows } = await client.query(sql, [...at, ...values]);
            return (rows[0] as { answer: unknown }).answer;
          }),
        );
      if (end !== undefined)
        return (await ask(
          "SELECT clockgrove.forget_member_news_address($1, $2, $3, $4, NULL) AS answer",
          [end],
        ))
          ? "ended"
          : "none";
      if (register === undefined) return "may";
      const address = keys && (await openNewsAddress(register, await keys()));
      if (address === undefined || !listed(clientOrigins, address.url)) return "refused";
      const answer = (await ask(
        "SELECT clockgrove.register_member_news_address($1, $2, $3, $4, $5, $6, $7) AS answer",
        [scope.spaceId, sha256Hex(new TextEncoder().encode(address.url)), address.id, register],
      )) as "registered" | "full" | "refused";
      if (answer === "registered") await wake(scope, context);
      return answer;
    },
  };
}

export type WorldNewsPort = ReturnType<typeof worldNews>;

/**
 * Whether the member `authorization` names may be told now that `eventId`, news of `kind`, happened
 * in the world at `happenedAt` while they were away, as `decideNews` rules it. The signal stands for all
 * the facts in `batch` when supplied. An approval is owed at
 * once to each address registered for them in that place. Ask again with the same `eventId` to
 * settle a delayed one; a settled one answers `deduplicated`, so it is sent once.
 */
export function signalWorldNews(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  { worldId, timelineId, spaceId }: Pick<RuntimeScope, "worldId" | "timelineId" | "spaceId">,
  kind: WorldNewsKind,
  eventId: string,
  happenedAt: Date,
  batch?: NewsByKind,
) {
  const at = [authorization.tenantId, worldId, timelineId];
  return withClientTransaction(client, { authorization }, async () => {
    const news = (await holdNews(client, at, false)) ?? { version: 0, agreement: NO_NEWS, used: 0 };
    const { rows } = await client.query(
      "SELECT version, decision FROM clockgrove.member_news_decisions($1, $2, $3) WHERE event_id = $4",
      [...at, eventId],
    );
    const now = nowDate();
    const { answer, keep } = decideNews(
      news,
      rows[0] as KeptSignal | undefined,
      kind,
      eventId,
      happenedAt,
      now,
    );
    if (keep)
      await client.query(
        "SELECT clockgrove.keep_member_news_signal($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10)",
        [
          ...at,
          spaceId,
          eventId,
          keep.version,
          JSON.stringify(keep.decision),
          JSON.stringify(
            batch ?? {
              [kind]: { eventId, happenedAt: happenedAt.toISOString() },
            },
          ),
          now,
          LONGEST_FRESH_HOURS,
        ],
      );
    return answer;
  });
}

/** A `WORLD_NEWS_ROUTE` body: `{scope, change?}`; without `change` it only reads. */
export function decodeWorldNewsBody(body: unknown): {
  readonly scope: RuntimeScope;
  readonly change?: NewsChange;
} {
  const { scope: named, change: asked, ...rest } = (body ?? {}) as Record<string, unknown>;
  if (Object.keys(rest).length > 0) throw new ContractDecodeError("body", "expected scope, change");
  const { version: _version, ...scope } = decodeObservationRequest(named);
  if (asked === undefined) return { scope };
  const change = parseNewsChange(JSON.stringify(asked), WORLD_NEWS_KINDS);
  if (change === undefined) throw new ContractDecodeError("change", "expected news choices");
  return { scope, change };
}

/** A `WORLD_NEWS_ADDRESS_ROUTE` body: `{scope}` with a sealed address to `register`, or one to `end`. */
export function decodeNewsAddressBody(body: unknown): {
  readonly scope: RuntimeScope;
  readonly register?: string;
  readonly end?: string;
} {
  const { scope: named, ...change } = (body ?? {}) as Record<string, unknown>;
  const { version: _version, ...scope } = decodeObservationRequest(named);
  const asked = addressChange.safeParse(change);
  if (!asked.success) throw new ContractDecodeError("body", "expected scope, register or end");
  const { register, end } = asked.data;
  return { scope, ...(register && { register }), ...(end && { end }) };
}
// The sealed length is the column's; the id's is too (db/schema/30_news_signals.sql).
const addressChange = z
  .strictObject({ register: z.string().min(1).max(8192), end: z.string().min(1).max(64) })
  .partial();
