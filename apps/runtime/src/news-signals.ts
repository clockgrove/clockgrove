// Tells storytellers that a visitor who is away has news (issue 2086). The five-minute cron finds the
// members with an address registered for them (visitor-news.ts), looks through what they would perceive
// of the place they play in, and posts one signal that says only that there is news. Their agreement
// (world-news.ts) decides it, and is read again before every post. docs/protocols/world-news.md.

import {
  type ArtifactStore,
  clockEarnedSimulationTime,
  type RuntimeAuthorizationContext,
  type WorldAuthorizationPort,
  wallMsUntil,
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
import { claimOn, commonsClaimsOf } from "@clockgrove/domain";
import { sha256Hex } from "@clockgrove/kernel";
import {
  guestScenePosition,
  type PostgreSqlClient,
  type PostgreSqlWorldOwnerReader,
  requireAbsentVisitor,
  type WebCryptoKeyring,
  withClientTransaction,
} from "@clockgrove/persistence";
import type { WebhookSender } from "@modelcontextprotocol/server/ext/events";
import { now, nowDate, toPlatform } from "./clock.js";
import { OBSERVE_GRANT } from "./inspector.js";
import { readScenePerceptions } from "./scene-perceptions.js";
import type { RuntimeScope } from "./types.js";
import { openNewsAddress, resealNewsAddress, sendNews } from "./visitor-news.js";
import { listed } from "./visitor-webhooks.js";
import { owesMove, skipRequests, turnKey } from "./waiting-news.js";
import { worldAuthorization } from "./world-commands.js";
import { holdNews, type KeptNews, mayStillSend, signalWorldNews } from "./world-news.js";
import {
  type NewsByKind,
  staleAt,
  WORLD_NEWS_KINDS,
  type WorldNewsKind,
} from "./world-news-kinds.js";

/**
 * Decision: a sweep takes no more members after 60 s, as the usage webhooks' sweep beside it. Any not
 * reached are first in the next, five minutes later.
 */
const SWEEP_MS = 60_000;
/** Decision: Four independent members leave room for the claiming client and authorization reads. */
const BATCH = 4;
/** Decision: a player is away 10 minutes after their last act: until then their storyteller is there. */
const AWAY_MS = 10 * 60_000;
/** Decision: a post that failed is tried again after one sweep, then twice as long each time, until stale. */
const RETRY_MS = 5 * 60_000;
/** Decision: 100 addresses a sweep are sealed again after a key change, so a thousand take an hour. */
const RESEALED = 100;

interface NewsStores {
  readonly reader: PostgreSqlWorldOwnerReader;
  readonly artifacts?: ArtifactStore;
}

export interface NewsSweep {
  readonly withMember: (
    operation: (client: PostgreSqlClient, stores: NewsStores) => Promise<void>,
  ) => Promise<void>;
  readonly world: WorldAuthorizationPort;
  readonly codeVersion: string;
  /** `ARTIFACT_KEYRING`, which sealed the addresses. */
  readonly keys: WebCryptoKeyring;
  /** `CLIENT_ORIGINS`: an origin no longer listed is sent nothing more. */
  readonly clientOrigins: ReadonlySet<string>;
  readonly sender: WebhookSender;
}

/** A member's place with something to look at, as the cron claimed it. */
interface DueMember extends RuntimeScope {
  readonly principalId: PrincipalId;
  readonly lookedThrough: bigint;
  readonly actedAt: Date;
  /** What was found before and not told yet. */
  readonly waiting: NewsByKind;
  /** When each claim of theirs was first found due, by its event. */
  readonly warned: Readonly<Record<string, string>>;
}

interface News {
  readonly eventId: string;
  readonly kind: WorldNewsKind;
  readonly wait?: string;
  readonly happenedAt: Date;
}

interface KeptSignal {
  readonly eventId: string;
  readonly status: DeliveryDecision["status"];
  readonly told: NewsByKind;
  readonly decidedAt: Date;
}

/**
 * Whether `signal` stood for the due `claim`: it named it, or another that was due with it, as the
 * account it sent them to showed both. A claim due since is news of its own, never told under this one.
 */
const stoodFor = ({ told, decidedAt }: KeptSignal, claim: News): boolean =>
  told.claim !== undefined &&
  (told.claim.eventId === claim.eventId || claim.happenedAt <= decidedAt);

const listNews = (news: NewsByKind): News[] =>
  Object.entries(news).map(([key, { eventId, happenedAt, wait, kind }]) => ({
    ...(wait && { wait }),
    kind: kind ?? (key as WorldNewsKind),
    eventId,
    happenedAt: new Date(happenedAt),
  }));

/** One pass over everyone with news waiting. One member's failure never stops the others. */
export async function sweepNewsSignals(client: PostgreSqlClient, sweep: NewsSweep) {
  const told = { sent: 0, failed: 0 };
  // The database stamps when it handed each member out, on the platform's time.
  const since = new Date(toPlatform(now()));
  const deadline = now() + SWEEP_MS;
  let broken: unknown;
  try {
    await reseal(client, sweep, deadline);
  } catch (error) {
    broken = error;
  }
  while (now() < deadline) {
    const at = nowDate();
    const { rows } = await client.query(
      `SELECT tenant_id, principal_id, world_id, timeline_id, space_id, looked_through, acted_at,
              waiting, warned
         FROM clockgrove.due_member_news($1, $2, $3, $4)`,
      [since, at, new Date(at.getTime() - AWAY_MS), BATCH],
    );
    if (rows.length === 0) break;
    const results = await Promise.allSettled(
      (rows as DueRow[]).map(async (row) => {
        if (now() >= deadline) return;
        const due = dueMember(row);
        const member = await memberContext(sweep, due.principalId, due);
        if (!member) return;
        await sweep.withMember(async (runtime, stores) => {
          // Whoever is left stays claimed until their lease ends.
          if (now() < deadline)
            await tellMember(runtime, { ...sweep, ...stores }, due, member, told);
        });
      }),
    );
    for (const result of results) if (result.status === "rejected") broken ??= result.reason;
  }
  if (broken !== undefined) throw broken;
  return told;
}

/** Seals again, under the keyring's current key, the addresses an older one sealed: that one can then go. */
async function reseal(client: PostgreSqlClient, { keys, withMember }: NewsSweep, deadline: number) {
  const { rows } = await client.query(
    `SELECT tenant_id, principal_id, world_id, timeline_id, sealed
       FROM clockgrove.member_news_addresses_to_reseal($1, $2)`,
    // A key's id has no wildcard in it: `KEK_ID`.
    [keys.kekIds.filter((id) => id !== keys.currentKekId).map((id) => `${id}.%`), RESEALED],
  );
  for (let offset = 0; offset < rows.length && now() < deadline; offset += BATCH) {
    const page = rows.slice(offset, offset + BATCH) as Record<string, string>[];
    const results = await Promise.allSettled(
      page.map(async (row) => {
        const authorization: RuntimeAuthorizationContext = {
          tenantId: decodeOpaqueId(row.tenant_id, "TenantId"),
          principalId: decodeOpaqueId(row.principal_id, "PrincipalId"),
          privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
        };
        const anew = await resealNewsAddress(row.sealed!, keys);
        await withMember(async (client) => {
          await withClientTransaction(client, { authorization }, () =>
            client.query("SELECT clockgrove.reseal_member_news_address($1, $2, $3, $4, $5)", [
              row.tenant_id,
              row.world_id,
              row.timeline_id,
              row.sealed,
              anew,
            ]),
          );
        });
      }),
    );
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }
}

type DueRow = Record<string, string> & {
  readonly waiting: never;
  readonly warned: never;
};

const dueMember = (row: DueRow): DueMember => ({
  tenantId: decodeOpaqueId(row.tenant_id, "TenantId"),
  worldId: decodeOpaqueId(row.world_id, "WorldId"),
  timelineId: decodeOpaqueId(row.timeline_id, "TimelineId"),
  spaceId: decodeOpaqueId(row.space_id, "SpaceId"),
  principalId: decodeOpaqueId(row.principal_id, "PrincipalId"),
  lookedThrough: BigInt(row.looked_through!),
  actedAt: new Date(row.acted_at!),
  waiting: row.waiting,
  warned: row.warned,
});

async function tellMember(
  client: PostgreSqlClient,
  sweep: NewsSweep & NewsStores,
  { principalId, lookedThrough, actedAt, waiting: before, warned, ...scope }: DueMember,
  member: NonNullable<Awaited<ReturnType<typeof memberContext>>>,
  told: { sent: number; failed: number },
) {
  const { context, canPlay } = member;
  const authorization = worldAuthorization(context);
  const at = [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId];
  const { news, signals } = await keptNews(client, authorization, at);
  if (news === undefined) return;
  const delayed = signals.find(({ status }) => status === "delayed");
  let through: bigint | null = null;
  // Read whatever is left of the limit: a signal still owed may tell of a claim.
  const stored = news.agreement.on ? await sweep.reader.hydrate(authorization, scope) : undefined;
  const claims =
    stored && context.personaId
      ? await claimsDue(sweep.reader, authorization, scope, stored, context.personaId, warned)
      : [];
  const waits =
    stored && canPlay
      ? await currentWaits(client, authorization, scope, context, stored)
      : new Set<string>();
  const applies = ({ kind, wait }: News) =>
    (kind !== "turn" && kind !== "skip") || (!!wait && waits.has(wait));
  // A claim's warning is read afresh below: tended since, it is no news.
  const found = listNews(before).filter(({ kind }) => kind !== "claim");
  if (stored && (delayed || news.used < news.agreement.limit)) {
    through = stored.coveredHeadSequence;
    // It is told once, however often it is looked at.
    found.push(
      ...claims.filter(
        (claim) =>
          !signals.some((signal) => signal.status === "approved" && stoodFor(signal, claim)),
      ),
      ...(await newsSince(client, sweep, scope, context, stored, lookedThrough, actedAt)),
    );
  }
  const present = now();
  const latest = new Map<string, News>();
  for (const one of found) {
    const { kind, happenedAt } = one;
    const key = one.wait ?? kind;
    if (
      applies(one) &&
      news.agreement.kinds.includes(kind) &&
      happenedAt > actedAt &&
      present < staleAt(kind, happenedAt) &&
      happenedAt >= (latest.get(key)?.happenedAt ?? actedAt)
    )
      latest.set(key, one);
  }
  // Each personal wait has its own cooldown. Other activity shares a cooldown by kind:
  // what comes meanwhile waits. A claim tended or lapsed since keeps no other quiet.
  const telling = [...latest.values()].filter(
    ({ kind, wait }) =>
      !signals.some((signal) => {
        const { status, decidedAt, told } = signal;
        const previous = told[wait ?? kind];
        return (
          status === "approved" &&
          decidedAt > actedAt &&
          previous &&
          present < staleAt(kind, new Date(previous.happenedAt)) &&
          (kind !== "claim" || claims.some((claim) => stoodFor(signal, claim)))
        );
      }),
  );
  // One signal says it all, so the news that lasts longest stands for the rest, each kept separately in
  // case they change what they agree to before it goes.
  const [lasting] = telling.sort(
    (a, b) => staleAt(b.kind, b.happenedAt) - staleAt(a.kind, a.happenedAt),
  );
  const waiting: NewsByKind = Object.fromEntries(
    [...latest].map(([key, { kind, eventId, happenedAt, wait }]) => [
      key,
      { eventId, happenedAt: happenedAt.toISOString(), ...(wait && { wait, kind }) },
    ]),
  );
  let approved = false;
  if (lasting) {
    const decide = (eventId: string) =>
      signalWorldNews(
        client,
        authorization,
        scope,
        lasting.kind,
        eventId,
        lasting.happenedAt,
        waiting,
      );
    let decision = await decide(delayed?.eventId ?? lasting.eventId);
    // They changed their agreement while it waited: it is asked again under what they now want.
    if (decision.reason === "consent_changed")
      decision = await decide(
        sha256Hex(new TextEncoder().encode(JSON.stringify([lasting.eventId, news.version]))),
      );
    approved = decision.status === "approved";
  } else if (delayed) {
    // They came back since, or want none of it now: what waited is settled as long past.
    const past = new Date(0);
    await signalWorldNews(client, authorization, scope, "friend", delayed.eventId, past);
  }
  await post(client, sweep, authorization, at, actedAt, claims, applies, told);
  await withClientTransaction(client, { authorization }, () =>
    client.query("SELECT clockgrove.member_news_looked($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)", [
      ...at,
      through?.toString() ?? null,
      JSON.stringify(approved ? {} : waiting),
      stored
        ? JSON.stringify(
            Object.fromEntries(claims.map(({ eventId, happenedAt }) => [eventId, happenedAt])),
          )
        : null,
    ]),
  );
}

/** Sends every signal now owed to the member's addresses in a place, each if their agreement still allows it. */
async function post(
  client: PostgreSqlClient,
  { keys, clientOrigins, sender }: NewsSweep,
  authorization: RuntimeAuthorizationContext,
  at: readonly string[],
  actedAt: Date,
  claims: readonly News[],
  applies: (one: News) => boolean,
  told: { sent: number; failed: number },
) {
  const { news, signals, addresses } = await keptNews(client, authorization, at);
  if (news === undefined) return;
  const time = nowDate();
  const outcomes = await Promise.all(
    addresses.map(async ({ address, sealed, signalId, attempts, attemptAt }) => {
      if (signalId === null || attemptAt === null || attemptAt > time) return undefined;
      const done = { address, sealed, signalId, again: null, id: undefined, sent: false };
      const signal = signals.find(({ eventId }) => eventId === signalId);
      // Any kind it stands for that they still agree to is enough to send it. A claim tended or lapsed
      // since is no news, and one due since is told under an id of its own.
      const fresh = listNews(signal?.told ?? {})
        .flatMap((one) =>
          one.kind === "claim" && signal ? claims.filter((claim) => stoodFor(signal, claim)) : one,
        )
        .filter((one) => applies(one) && one.happenedAt > actedAt)
        .map(({ kind, happenedAt }) => ({
          may: mayStillSend(news, kind, happenedAt, time),
          until: staleAt(kind, happenedAt),
        }));
      const sending = fresh.filter(({ may }) => may === "send");
      if (sending.length === 0) return fresh.some(({ may }) => may === "wait") ? undefined : done;
      const to = await openNewsAddress(sealed, keys);
      // Its key is not in the ring: it waits for that to be put back, until it is stale.
      if (to === undefined) return undefined;
      if (!listed(clientOrigins, to.url)) return done;
      // An id of its own: the event's would let one world's storytellers compare what they were told of.
      const id = sha256Hex(new TextEncoder().encode(JSON.stringify([to.secret, to.id, signalId])));
      const outcome = await sendNews(to, id, time, sender);
      if (outcome === "gone") return { ...done, id: to.id };
      told[outcome] += 1;
      const again = new Date(time.getTime() + RETRY_MS * 2 ** attempts);
      if (outcome === "sent") return { ...done, sent: true };
      return again.getTime() >= Math.max(...sending.map(({ until }) => until))
        ? done
        : { ...done, again };
    }),
  );
  const settled = outcomes.filter((outcome) => outcome !== undefined);
  if (!settled.length) return;
  // Keep both registration fences: a replacement address or a newer signal survives the post.
  await withClientTransaction(client, { authorization }, () =>
    client.query(
      `SELECT CASE WHEN sent THEN clockgrove.member_news_delivered($1,$2,$3,"signalId") END,
              CASE WHEN id IS NOT NULL THEN clockgrove.forget_member_news_address($1,$2,$3,id,sealed) END,
              CASE WHEN id IS NULL THEN clockgrove.settle_member_news_address($1,$2,$3,$4,address,sealed,"signalId",again) END
       FROM jsonb_to_recordset($5::jsonb)
         AS o(address text, sealed text, "signalId" text, again timestamptz, id text, sent boolean)`,
      [...at, JSON.stringify(settled)],
    ),
  );
}

/** The member's agreement, what was decided under it of a place, and where they are to be told of it. */
function keptNews(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  at: readonly string[],
) {
  return withClientTransaction(client, { authorization }, async () => {
    const news: KeptNews | undefined = await holdNews(client, at.slice(0, 3), false);
    // An upgraded row was decided at no known time: '-infinity', which no Date holds.
    const [signals, addresses] = await Promise.all([
      client.query(
        `SELECT event_id AS "eventId", decision ->> 'status' AS status, told,
              greatest(decided_at, 'epoch') AS "decidedAt"
         FROM clockgrove.member_news_decisions($1, $2, $3) WHERE space_id = $4`,
        at,
      ),
      client.query(
        `SELECT address, sealed, signal_id AS "signalId", attempts, attempt_at AS "attemptAt"
         FROM clockgrove.member_news_addresses_of($1, $2, $3, $4)`,
        at,
      ),
    ]);
    const date = (value: unknown) => new Date(value as string);
    return {
      news,
      signals: (signals.rows as KeptSignal[]).map((row) => ({
        ...row,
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

type Stored = Awaited<ReturnType<PostgreSqlWorldOwnerReader["hydrate"]>>;

/**
 * The claims of `personaId` their own account warns of now, latest first, each from when its warning
 * began: `warned` when it was found before. Time alone brings it, so no event tells of it; tended and
 * due again, it is another.
 */
async function claimsDue(
  reader: PostgreSqlWorldOwnerReader,
  authorization: RuntimeAuthorizationContext,
  scope: RuntimeScope,
  { document: { state }, clockPolicy: clock, partitionId }: Stored,
  personaId: string,
  warned: DueMember["warned"],
): Promise<News[]> {
  if (clock === undefined) return [];
  const present = now();
  const earned = clockEarnedSimulationTime(clock, BigInt(present));
  const time = earned > state.simulationTime ? earned : state.simulationTime;
  const plots = (state.plots ?? [])
    .filter(({ holderPersonaId }) => holderPersonaId === personaId)
    .flatMap(({ plotId }) => claimOn(state, "plot", plotId) ?? []);
  const due: News[] = [];
  for (const { place, id, warnAt, deadline } of [...commonsClaimsOf(state, personaId), ...plots]) {
    if (warnAt > time || time >= deadline) continue;
    const eventId = sha256Hex(
      new TextEncoder().encode(JSON.stringify(["claim", place, id, deadline.toString()])),
    );
    const happenedAt = new Date(
      warned[eventId] ??
        (await reachedAt(reader, authorization, scope, partitionId, warnAt, present)),
    );
    due.push({ kind: "claim", eventId, happenedAt });
  }
  return due.sort((a, b) => b.happenedAt.getTime() - a.happenedAt.getTime());
}

/**
 * When the place's time, now past `time`, reached it, by every clock it ran under since. Where only a
 * bound is known (time moved ahead of its clock) it is the earliest the journal shows.
 */
async function reachedAt(
  reader: PostgreSqlWorldOwnerReader,
  authorization: RuntimeAuthorizationContext,
  scope: RuntimeScope,
  partitionId: Stored["partitionId"],
  time: bigint,
  present: number,
): Promise<number> {
  // What a change older than any fresh warning came after need not be read.
  const fresh = WORLD_NEWS_KINDS.claim.staleAfterHours * 60 * 60_000;
  const since = new Date(toPlatform(present - fresh));
  const { changes, eventAt } = await reader.clockHistory(
    authorization,
    scope,
    partitionId,
    time,
    since,
  );
  const index = changes.findLastIndex(
    ({ policy }) => clockEarnedSimulationTime(policy, policy.wallAnchor) < time,
  );
  const under = changes[index]?.policy;
  const next = changes[index + 1];
  const known = [present];
  if (under?.running)
    known.push(Number(under.wallAnchor + wallMsUntil(under, time, under.wallAnchor)));
  // A game's ending stops the clock but keeps its wall anchor, so when that was written counts too.
  if (next) known.push(Math.max(Number(next.policy.wallAnchor), next.writtenAt.getTime()));
  if (eventAt) known.push(eventAt.getTime());
  return Math.min(...known);
}

/** Recheck personal waits even when no new scene event arrived, including on a retry. */
async function currentWaits(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
  stored: Stored,
) {
  const { principalId, personaId, worldMembershipId } = context;
  if (!personaId || !worldMembershipId) return new Set<string>();
  const { rows } = await withClientTransaction(client, { authorization }, () =>
    client.query("SELECT clockgrove.asked_waits($1, $2, $3) AS asked", [
      scope.worldId,
      scope.timelineId,
      scope.spaceId,
    ]),
  );
  const waits = new Set((rows[0] as { asked: string[] }).asked);
  const reader = { principalId, personaId, worldMembershipId };
  const {
    document: { state },
    clockPolicy: clock,
    partitionId,
  } = stored;
  if (clock?.skip?.some((one) => one.until !== undefined)) {
    const visitors = await requireAbsentVisitor(
      client,
      authorization,
      { ...scope, partitionId, personaId, worldMembershipId, watching: true },
      state.visitors ?? [],
    );
    for (const { wait } of skipRequests(clock, { ...state, visitors }, reader)) waits.add(wait);
  }
  for (const { gameId, turn } of state.games?.open ?? []) {
    if (
      !turn ||
      (clock?.running !== false && turn.deadline && BigInt(turn.deadline) <= BigInt(now()))
    )
      continue;
    for (const present of [false, true])
      if (owesMove(state, gameId, turn, reader, present)) waits.add(turnKey(gameId, turn, present));
  }
  return waits;
}

/** What the member would perceive since `lookedThrough`, or since a guest last read, as kinds of news. */
async function newsSince(
  client: PostgreSqlClient,
  { reader, artifacts }: NewsStores,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
  stored: Stored,
  lookedThrough: bigint,
  actedAt: Date,
): Promise<News[]> {
  const authorization = worldAuthorization(context);
  const { principalId, personaId, worldMembershipId } = context;
  const through = stored.coveredHeadSequence;
  const found: News[] = [];
  if (!personaId || !worldMembershipId) return found;
  const place = { ...scope, partitionId: stored.partitionId, personaId, worldMembershipId };
  const { consumed } = await guestScenePosition(client, authorization, place);
  const after = consumed !== null && consumed > lookedThrough ? consumed : lookedThrough;
  if (after >= through) return found;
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
      absent: true,
      describe: false,
      cues: [],
      ...(artifacts && { artifacts }),
      guestEvidence: {
        joined() {},
        perceived(frame, _sequence, source, category, _subject, said) {
          const { eventId, recordedAt, attribution } = source;
          if (recordedAt === undefined) return;
          const happenedAt = new Date(recordedAt);
          if (category === "turn" || category === "skip") {
            if (source.wait) found.push({ eventId, kind: category, happenedAt, wait: source.wait });
            return;
          }
          // A seat notice can come from the clock. Only the scene reader knows who heard it.
          if (category === "game") found.push({ eventId, kind: "outcome", happenedAt });
          if (attribution === undefined) return;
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
          // A distant call without its words is still resident news, but no separate act.
          if (source.type === "character.called") {
            if (frame.detailLevel === "full") found.push({ eventId, kind: "speech", happenedAt });
          } else if (category !== "game") {
            const kind =
              said || category === "say" || category === "whisper"
                ? "speech"
                : category === "join" || category === "movement" || category === "footsteps"
                  ? "visitor"
                  : "act";
            found.push({ eventId, kind, happenedAt });
          }
          found.push({
            eventId,
            kind: resident ? "resident" : "friend",
            happenedAt,
          });
        },
      },
    },
  );
  return found;
}

/** The member as they may act now: their membership is read afresh, and only to observe. */
async function memberContext(
  { world, codeVersion }: NewsSweep,
  principalId: PrincipalId,
  { tenantId, worldId, timelineId, spaceId }: RuntimeScope,
): Promise<{ context: TrustedExecutionContext; canPlay: boolean } | undefined> {
  const scope = { tenantId, worldId, timelineId, spaceId };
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
  const context = constructTrustedExecutionContext({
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
  return { context, canPlay: authority.grants.some((grant) => grant === "runtime:world-command") };
}
