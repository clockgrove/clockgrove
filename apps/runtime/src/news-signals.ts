// Tells storytellers that a visitor who is away has news (issue 2086). The five-minute cron finds the
// members with an address registered for them (visitor-news.ts), looks through what they would perceive
// of the place they play in, and posts one signal that says only that there is news. Their agreement
// (world-news.ts) decides it, and is read again before every post. docs/protocols/world-news.md.

import {
  type ArtifactStore,
  type RuntimeAuthorizationContext,
  type WorldAuthorizationPort,
} from "@clockgrove/application";
import {
  type DeliveryDecision,
  decodeOpaqueId,
  NO_SCENE_INTEREST,
  type PrincipalId,
} from "@clockgrove/contracts";
import {
  constructTrustedExecutionContext,
  type TrustedExecutionContext,
} from "@clockgrove/contracts/trusted";
import { sha256Hex } from "@clockgrove/kernel";
import {
  guestScenePosition,
  type PostgreSqlClient,
  type PostgreSqlWorldOwnerReader,
  withClientTransaction,
} from "@clockgrove/persistence";
import type { WebhookSender } from "@modelcontextprotocol/server/ext/events";
import { now, nowDate, toPlatform } from "./clock.js";
import { OBSERVE_GRANT } from "./inspector.js";
import { readScenePerceptions } from "./scene-perceptions.js";
import type { RuntimeScope } from "./types.js";
import { openNewsAddress, sendNews } from "./visitor-news.js";
import { listed } from "./visitor-webhooks.js";
import { worldAuthorization } from "./world-commands.js";
import { holdNews, type KeptNews, mayStillSend, signalWorldNews } from "./world-news.js";
import { staleAt, type WorldNewsKind } from "./world-news-kinds.js";

/**
 * Decision: a sweep takes no more members after 60 s, as the usage webhooks' sweep beside it. Any not
 * reached are first in the next, five minutes later.
 */
const SWEEP_MS = 60_000;
/** Decision: 10 at a time, one after another, so their 2-minute lease outlasts the batch. */
const BATCH = 10;
/** Decision: a player is away 10 minutes after their last act: until then their storyteller is there. */
const AWAY_MS = 10 * 60_000;
/** Decision: a post that failed is tried again after one sweep, then twice as long each time, until stale. */
const RETRY_MS = 5 * 60_000;

export interface NewsSweep {
  readonly reader: PostgreSqlWorldOwnerReader;
  readonly artifacts?: ArtifactStore;
  readonly world: WorldAuthorizationPort;
  readonly codeVersion: string;
  /** `RUNTIME_SIGNING_SECRET`, which sealed the addresses. */
  readonly signing: string;
  /** `CLIENT_ORIGINS`: an origin no longer listed is sent nothing more. */
  readonly clientOrigins: ReadonlySet<string>;
  readonly sender: WebhookSender;
}

/** A member with something to look at, as the cron claimed them. */
interface DueMember extends RuntimeScope {
  readonly principalId: PrincipalId;
  readonly lookedThrough: bigint;
  readonly actedAt: Date;
}

interface News {
  readonly eventId: string;
  readonly kind: WorldNewsKind;
  readonly happenedAt: Date;
}

interface KeptSignal extends News {
  readonly version: number;
  readonly status: DeliveryDecision["status"];
  readonly decidedAt: Date;
}

/** One pass over everyone with news waiting. One member's failure never stops the others. */
export async function sweepNewsSignals(client: PostgreSqlClient, sweep: NewsSweep) {
  const told = { sent: 0, failed: 0 };
  // The database stamps when it handed each member out, on the platform's time.
  const since = new Date(toPlatform(now()));
  const deadline = now() + SWEEP_MS;
  let broken: unknown;
  while (now() < deadline) {
    const at = nowDate();
    const { rows } = await client.query(
      `SELECT tenant_id, principal_id, world_id, timeline_id, space_id, looked_through, acted_at
         FROM clockgrove.due_member_news($1, $2, $3, $4)`,
      [since, at, new Date(at.getTime() - AWAY_MS), BATCH],
    );
    if (rows.length === 0) break;
    for (const row of rows as Record<string, string>[]) {
      // Whoever is left stays claimed until their lease ends.
      if (now() >= deadline) break;
      try {
        await tellMember(client, sweep, dueMember(row), told);
      } catch (error) {
        broken ??= error;
      }
    }
  }
  if (broken !== undefined) throw broken;
  return told;
}

const dueMember = (row: Record<string, string>): DueMember => ({
  tenantId: decodeOpaqueId(row.tenant_id, "TenantId"),
  worldId: decodeOpaqueId(row.world_id, "WorldId"),
  timelineId: decodeOpaqueId(row.timeline_id, "TimelineId"),
  spaceId: decodeOpaqueId(row.space_id, "SpaceId"),
  principalId: decodeOpaqueId(row.principal_id, "PrincipalId"),
  lookedThrough: BigInt(row.looked_through!),
  actedAt: new Date(row.acted_at!),
});

async function tellMember(
  client: PostgreSqlClient,
  sweep: NewsSweep,
  { principalId, lookedThrough, actedAt, ...scope }: DueMember,
  told: { sent: number; failed: number },
) {
  const context = await memberContext(sweep, principalId, scope);
  // Banned, or let in no longer: they stay claimed for a while, and are sent nothing.
  if (context === undefined) return;
  const authorization = worldAuthorization(context);
  const at = [scope.tenantId, scope.worldId, scope.timelineId];
  const { news, signals } = await keptNews(client, authorization, at);
  if (news === undefined) return;
  const waiting = signals.find(({ status }) => status === "delayed");
  let through: bigint | null = null;
  let found: News[] = [];
  if (news.agreement.on && (waiting || news.used < news.agreement.limit))
    ({ through, found } = await newsSince(client, sweep, scope, context, lookedThrough, actedAt));
  const present = now();
  const fresh = found.filter(
    ({ kind, happenedAt }) =>
      news.agreement.kinds.includes(kind) &&
      happenedAt > actedAt &&
      present < staleAt(kind, happenedAt) &&
      // Once told of a kind they hear no more of it until they act, or until what they were told is stale.
      !signals.some(
        (signal) =>
          signal.kind === kind &&
          signal.status === "approved" &&
          signal.decidedAt > actedAt &&
          present < staleAt(kind, signal.decidedAt),
      ),
  );
  if (waiting && waiting.happenedAt > actedAt) fresh.push(waiting);
  // One signal says it all, so the news that lasts longest stands for the rest.
  const [lasting] = fresh.sort(
    (a, b) => staleAt(b.kind, b.happenedAt) - staleAt(a.kind, a.happenedAt),
  );
  const decide = (eventId: string, { kind, happenedAt }: News) =>
    signalWorldNews(client, authorization, scope, kind, eventId, happenedAt);
  // They came back since: what waited is no news to them, so it is settled as long past.
  if (waiting && !lasting) await decide(waiting.eventId, { ...waiting, happenedAt: new Date(0) });
  if (lasting) {
    const { reason } = await decide(waiting?.eventId ?? lasting.eventId, lasting);
    // They changed their agreement while it waited: it is asked again under what they now want.
    if (reason === "consent_changed") {
      const renewed = sha256Hex(
        new TextEncoder().encode(JSON.stringify([lasting.eventId, news.version])),
      );
      await decide(renewed, lasting);
    }
  }
  await post(client, sweep, authorization, at, actedAt, told);
  await withClientTransaction(client, { authorization }, () =>
    client.query("SELECT clockgrove.member_news_looked($1, $2, $3, $4)", [
      ...at,
      through?.toString() ?? null,
    ]),
  );
}

/** Sends every signal now owed to the member's addresses, each if their agreement still allows it. */
async function post(
  client: PostgreSqlClient,
  { signing, clientOrigins, sender }: NewsSweep,
  authorization: RuntimeAuthorizationContext,
  at: readonly string[],
  actedAt: Date,
  told: { sent: number; failed: number },
) {
  const { news, signals, addresses } = await keptNews(client, authorization, at);
  if (news === undefined) return;
  const time = nowDate();
  const outcomes = await Promise.all(
    addresses.map(async ({ address, sealed, signalId, attempts, attemptAt }) => {
      if (signalId === null || attemptAt === null || attemptAt > time) return undefined;
      const done = { address, signalId, again: null, id: undefined };
      const signal = signals.find(({ eventId }) => eventId === signalId);
      if (signal === undefined || signal.happenedAt <= actedAt) return done;
      const may = mayStillSend(news, signal.kind, signal.happenedAt, time);
      if (may === "wait") return undefined;
      const to = await openNewsAddress(sealed, signing);
      if (may === "drop" || to === undefined || !listed(clientOrigins, to.url)) return done;
      const { tenantId, principalId } = authorization;
      // An id of its own: the event's would let one world's storytellers compare what they were told of.
      const id = sha256Hex(
        new TextEncoder().encode(JSON.stringify([signing, tenantId, principalId, to.id, signalId])),
      );
      const outcome = await sendNews(to, id, time, sender);
      if (outcome === "gone") return { ...done, id: to.id };
      told[outcome] += 1;
      const again = new Date(time.getTime() + RETRY_MS * 2 ** attempts);
      return outcome === "sent" || again.getTime() >= staleAt(signal.kind, signal.happenedAt)
        ? done
        : { ...done, again };
    }),
  );
  await withClientTransaction(client, { authorization }, async () => {
    for (const outcome of outcomes) {
      if (outcome === undefined) continue;
      const { address, signalId, again, id } = outcome;
      if (id !== undefined)
        await client.query("SELECT clockgrove.forget_member_news_address($1, $2, $3, $4)", [
          ...at,
          id,
        ]);
      else
        await client.query("SELECT clockgrove.settle_member_news_address($1, $2, $3, $4, $5, $6)", [
          ...at,
          address,
          signalId,
          again,
        ]);
    }
  });
}

/** The member's agreement, what was decided under it, and where they are to be told. */
function keptNews(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  at: readonly string[],
) {
  return withClientTransaction(client, { authorization }, async () => {
    const news: KeptNews | undefined = await holdNews(client, at, false);
    // An upgraded row happened at no known time: '-infinity', which no Date holds.
    const signals = await client.query(
      `SELECT event_id AS "eventId", version, decision ->> 'status' AS status, kind,
              greatest(happened_at, 'epoch') AS "happenedAt", greatest(decided_at, 'epoch') AS "decidedAt"
         FROM clockgrove.member_news_decisions($1, $2, $3)`,
      at,
    );
    const addresses = await client.query(
      `SELECT address, sealed, signal_id AS "signalId", attempts, attempt_at AS "attemptAt"
         FROM clockgrove.member_news_addresses_of($1, $2, $3)`,
      at,
    );
    const date = (value: unknown) => new Date(value as string);
    return {
      news,
      signals: (signals.rows as KeptSignal[]).map((row) => ({
        ...row,
        happenedAt: date(row.happenedAt),
        decidedAt: date(row.decidedAt),
      })),
      addresses: (
        addresses.rows as {
          address: string;
          sealed: string;
          signalId: string | null;
          attempts: number;
          attemptAt: unknown;
        }[]
      ).map((row) => ({ ...row, attemptAt: row.attemptAt === null ? null : date(row.attemptAt) })),
    };
  });
}

/** What the member would perceive since `lookedThrough`, or since a guest last read, as kinds of news. */
async function newsSince(
  client: PostgreSqlClient,
  { reader, artifacts }: NewsSweep,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
  lookedThrough: bigint,
  actedAt: Date,
): Promise<{ through: bigint; found: News[] }> {
  const authorization = worldAuthorization(context);
  const { principalId, personaId, worldMembershipId } = context;
  const stored = await reader.hydrate(authorization, scope);
  const through = stored.coveredHeadSequence;
  const found: News[] = [];
  if (!personaId || !worldMembershipId) return { through, found };
  const place = { ...scope, partitionId: stored.partitionId, personaId, worldMembershipId };
  const { consumed } = await guestScenePosition(client, authorization, place);
  const after = consumed !== null && consumed > lookedThrough ? consumed : lookedThrough;
  if (after >= through) return { through, found };
  const residents = new Set<string>(stored.document.state.entities.map(({ objectId }) => objectId));
  await readScenePerceptions(
    client,
    reader,
    context,
    {
      principalId,
      acknowledgedRevision: null,
      connectionVersion: 1,
      audience: { ...scope, privacyClass: "public_scene", interest: NO_SCENE_INTEREST },
    },
    {
      after,
      stored,
      describe: false,
      cues: [],
      ...(artifacts && { artifacts }),
      guestEvidence: {
        joined() {},
        perceived(frame, _sequence, source, _category, _subject, said) {
          const { eventId, recordedAt, attribution } = source;
          if (recordedAt === undefined || attribution === undefined) return;
          const happenedAt = new Date(recordedAt);
          const resident =
            said !== undefined ||
            residents.has(attribution.effectiveActorId) ||
            (attribution.personaId === undefined && "actorId" in frame && frame.actorId);
          // Weather and the like is nobody's doing.
          if (!resident && attribution.personaId === undefined) return;
          // Their own acts are no news, nor is a resident's answer to them while they were still there.
          if (
            source.principalId === principalId &&
            (!resident || happenedAt.getTime() <= actedAt.getTime() + AWAY_MS)
          )
            return;
          found.push({
            eventId,
            kind: resident ? "resident" : "friend",
            happenedAt,
          });
        },
      },
    },
  );
  return { through, found };
}

/** The member as they may act now: their membership is read afresh, and only to observe. */
async function memberContext(
  { world, codeVersion }: NewsSweep,
  principalId: PrincipalId,
  scope: RuntimeScope,
): Promise<TrustedExecutionContext | undefined> {
  const authority = await world.resolveWorld(principalId, scope);
  if (
    authority === undefined ||
    authority.banned === true ||
    authority.principalId !== principalId ||
    authority.spaceId !== scope.spaceId ||
    !authority.grants.some((grant) => grant === OBSERVE_GRANT) ||
    !authority.privacyCeiling.allowedCategories.includes("public_scene")
  )
    return undefined;
  return constructTrustedExecutionContext({
    version: 1,
    ...scope,
    principalId,
    worldMembershipId: authority.membershipId,
    personaId: authority.personaId,
    roles: authority.roles,
    grants: [OBSERVE_GRANT],
    privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
    correlationId: crypto.randomUUID(),
    requestId: crypto.randomUUID(),
    callerKind: "system",
    facts: {},
    authentication: { method: "system" },
    codeVersion,
    protocolVersion: 1,
  });
}
