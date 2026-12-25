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
import { type PostgreSqlClient, withClientTransaction } from "@clockgrove/persistence";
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
import { behaviorPolicyOf, visitorPolicyOf } from "./visitors.js";
import { worldAuthorization } from "./world-commands.js";
import {
  offeredWorldNews,
  WORLD_NEWS_KINDS,
  type WorldNewsKind,
  type WorldNewsRules,
} from "./world-news-kinds.js";

/**
 * The rules of the world `policies` are installed in; `forOne`, it was started for its keeper alone.
 * Turns and skips are not built in the living path yet, so no pack has them.
 */
export function worldNewsRules(policies: readonly unknown[], forOne: boolean): WorldNewsRules {
  const policy = visitorPolicyOf(policies);
  return {
    others: policy !== undefined && !forOne && (policy.maximumPlayers ?? Infinity) > 1,
    lapses:
      policy !== undefined &&
      (policy.commons?.claims?.lapse ?? behaviorPolicyOf(policies)?.plots?.claims?.lapse) !==
        undefined,
  };
}

/** A member's agreement as it is kept: `version` counts its changes, and 0 is none ever made. */
interface KeptNews {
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
 * Whether a member may be told now of the event `eventId`, news of `kind`; `held` is what was kept
 * for it before. The engine's delivery policy decides, reading their agreement as its consent.
 * `keep` is what to keep for the event, if anything changed. `handle` comes only with an approval
 * under the agreement as it stands.
 */
function decideNews(
  { version, agreement, used }: KeptNews,
  held: KeptSignal | undefined,
  kind: WorldNewsKind,
  eventId: string,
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
  if (decision.status !== "rejected" && !held && used >= agreement.limit)
    decision = { ...decision, status: "rejected", reason: "budget_exhausted" };
  return {
    answer: { ...decision, disposition: "recorded", handle: handleFor(decision) },
    ...((held || decision.status !== "rejected") && { keep: { version: asked, decision } }),
  };
}

type WithClient = <T>(operation: (client: PostgreSqlClient) => Promise<T>) => Promise<T>;
type Held = KeptNews & { readonly forOne: boolean };

/** The caller's agreement, held until the transaction ends; undefined when they are no member. */
async function hold(
  client: PostgreSqlClient,
  scope: readonly string[],
  opening: boolean,
): Promise<Held | undefined> {
  const { rows } = await client.query(
    `SELECT version, agreement, used, for_one AS "forOne" FROM clockgrove.hold_member_news($1, $2, $3, $4)`,
    [...scope, opening],
  );
  const [row] = rows as (Omit<Held, "agreement"> & {
    agreement: NewsAgreement | null;
  })[];
  return row && { ...row, agreement: row.agreement ?? NO_NEWS };
}

export function worldNews(
  withClient: WithClient,
  policiesOf: (
    scope: RuntimeScope,
    context: TrustedExecutionContext,
  ) => Promise<readonly unknown[]>,
) {
  return {
    /** The caller's own agreement, after `change` when given, or the plain reason it cannot be made. */
    async agree(scope: RuntimeScope, context: TrustedExecutionContext, change?: NewsChange) {
      const policies = await policiesOf(scope, context);
      const authorization = worldAuthorization(context);
      const { tenantId, worldId, timelineId } = scope;
      const at = [tenantId, worldId, timelineId];
      return withClient((client) =>
        withClientTransaction(client, { authorization }, async () => {
          const held = await hold(client, at, change !== undefined);
          if (held === undefined) return undefined;
          const { used, forOne } = held;
          const offered = offeredWorldNews(worldNewsRules(policies, forOne));
          let { agreement } = held;
          if (change) {
            const next = changedNews(agreement, change, offered, used, "world");
            if (typeof next === "string") return next;
            agreement = next;
            await client.query("SELECT clockgrove.keep_member_news($1, $2, $3, $4::jsonb)", [
              ...at,
              JSON.stringify(agreement),
            ]);
          }
          return {
            ...agreement,
            used,
            offered: offered.map((kind) => ({
              kind,
              description: WORLD_NEWS_KINDS[kind].description,
            })),
          };
        }),
      );
    },
  };
}

export type WorldNewsPort = ReturnType<typeof worldNews>;

/**
 * Whether the member `authorization` names may be told now that `eventId`, news of `kind`, happened
 * in the world while they were away, as `decideNews` rules it. Ask again with the same `eventId` to
 * settle a delayed one; a settled one answers `deduplicated`, so it is sent once.
 */
export function signalWorldNews(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  { worldId, timelineId }: Pick<RuntimeScope, "worldId" | "timelineId">,
  kind: WorldNewsKind,
  eventId: string,
) {
  const at = [authorization.tenantId, worldId, timelineId];
  return withClientTransaction(client, { authorization }, async () => {
    const news = (await hold(client, at, false)) ?? { version: 0, agreement: NO_NEWS, used: 0 };
    const { rows } = await client.query(
      "SELECT version, decision FROM clockgrove.member_news_signal($1, $2, $3, $4)",
      [...at, eventId],
    );
    const { answer, keep } = decideNews(
      news,
      rows[0] as KeptSignal | undefined,
      kind,
      eventId,
      nowDate(),
    );
    if (keep)
      await client.query(
        "SELECT clockgrove.keep_member_news_signal($1, $2, $3, $4, $5, $6::jsonb)",
        [...at, eventId, keep.version, JSON.stringify(keep.decision)],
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
  const change = parseNewsChange(JSON.stringify(asked));
  if (change === undefined) throw new ContractDecodeError("change", "expected news choices");
  return { scope, change };
}
