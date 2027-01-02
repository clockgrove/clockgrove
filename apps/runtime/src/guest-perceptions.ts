// What a shared guest perceived since its last MCP call (issue 1761): the world's own scene
// perceptions, as a live scene delivers them, read from the guest's last reported place through the
// partition's head. The server stores the last consumed sequence, including private hearings.

import {
  type ArtifactStore,
  AuthorizationRefusedError,
  VISITOR_MEDIA,
  VISITOR_TRANSITION,
} from "@clockgrove/application";
import { NO_SCENE_INTEREST, type ScenePerception } from "@clockgrove/contracts";
import { heardDoor } from "@clockgrove/contracts/client";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { gameEndingFor, gameFactOf } from "@clockgrove/domain";
import { nameReading, screenedByCover, sha256Hex, visitorsOf } from "@clockgrove/kernel";
import {
  advanceGuestScenePosition,
  claimGuestOpening,
  guestScenePosition,
  type HydratedWorldOwner,
  keepsNotebook,
  type PostgreSqlClient,
  type PostgreSqlWorldOwnerReader,
  playerStays,
  presentVisitors,
  recordGuestVisit,
  replayGuestEndings,
  visitorAttempts,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { jwtVerify, SignJWT } from "jose";
import { nowDate } from "./clock.js";
import { citationOf, guestCitation, openedEvents } from "./guest-citations.js";
import { explanation, ownAct, residentOrigin } from "./guest-why.js";
import { historicalMoment } from "./historical-look.js";
import { type HistoryRequest, playerHistory } from "./player-history.js";
import {
  DANGER,
  DELIVERY,
  gameNotice,
  HARM_RESOLVER,
  HOLDING_ALONE,
  isNotice,
  type PerceivedSource,
  ROUND_ALONE,
  readScenePerceptions,
} from "./scene-perceptions.js";
import { type SceneInputs, sceneInputs, stayHistory } from "./stay-history.js";
import type { RuntimeScope } from "./types.js";
import { behaviorPolicyOf, visitorPolicyOf } from "./visitors.js";
import {
  isWorldWatcher,
  PostgreSqlCommandOwner,
  publicVisitor,
  worldAuthorization,
} from "./world-commands.js";
import { worldMediaStore } from "./world-media-store.js";

interface GuestSpeech {
  readonly speaker:
    | ReturnType<typeof publicVisitor>
    | ({ readonly id: string; readonly name: string; readonly kind: "inhabitant" } & ReturnType<
        typeof nameReading
      >);
  readonly kind: "say" | "emote" | "whisper";
  readonly text: string;
  readonly private?: true;
}

/** The mark on a part of an answer that nobody else here could perceive. */
const forOnePlayer = (kind: string) =>
  kind === DANGER ||
  kind === DELIVERY ||
  kind === "whisper" ||
  kind === "skip" ||
  kind === "turn" ||
  kind === "withdrawal" ||
  kind === HOLDING_ALONE ||
  kind === ROUND_ALONE
    ? { private: true as const }
    : {};

type Perception = { category: string; private?: true } & (
  | {
      text: string;
      personId?: string;
      placeId?: string;
      hearingCause?: Extract<ScenePerception, { detailLevel: "full" }>["hearingCause"];
    }
  | { speech: GuestSpeech }
);
type PerceivedEvent = Perception & { eventId: string };

interface OwnCause {
  text: string;
  cause: string | undefined;
  /** A view or hearing of media, told by its own account or, once withdrawn, not at all. */
  media: boolean;
}

interface Evidence {
  injury: boolean;
  origin?: ReturnType<typeof residentOrigin>;
  visible: PerceivedEvent;
  reasonCode: string;
  modality: string;
  cause: string | undefined;
}

function guestCause(source: PerceivedSource) {
  const id = source.causationId ?? source.attribution?.immediateCauseId;
  return id && guestCitation(id);
}

type OwnedEvent = PerceivedEvent & { you?: true };

const ownEvent = (eventId: string, text: string) =>
  ({ eventId, category: "act", private: true, you: true, text }) as const;

function openEvents(
  evidence: Map<string, Evidence>,
  own: Map<string, OwnCause>,
  ids: readonly string[],
) {
  // Resolve every hop against the listener's projection. Hidden and unknown ids are indistinguishable.
  const events = [];
  for (const id of new Set(ids.map(citationOf))) {
    const event = evidence.get(id);
    const did = own.get(id);
    if (!event && (!did || did.media)) continue;
    const cause = event ? event.cause : did?.cause;
    const causes: OwnedEvent[] = [];
    const seen = new Set([id]);
    let missed = event?.origin === "missed";
    let next = cause;
    while (next && !seen.has(next)) {
      seen.add(next);
      const parent = evidence.get(next);
      const mine = own.get(next);
      missed ||= parent?.origin === "missed";
      if (parent) causes.push({ ...parent.visible, ...(mine && { you: true as const }) });
      else if (mine && !mine.media) causes.push(ownEvent(next, mine.text));
      else break;
      next = parent?.cause ?? mine?.cause;
    }
    const chain = { causes, ...((missed || next) && { missed: true }) };
    // Nobody perceives their own act as news, but a notebook cites it.
    if (!event) {
      events.push({ ...ownEvent(id, did!.text), why: { reasonCode: "own-act", ...chain } });
      continue;
    }
    const { reasonCode, modality, visible } = event;
    events.push({
      ...visible,
      why: {
        reasonCode,
        modality,
        ...explanation(event.origin, !!cause && own.has(cause)),
        ...chain,
      },
    });
  }
  return openedEvents(ids, events);
}

/** Entry consumes unread perceptions. Other selectors only reread them. */
export type GuestPerceptionQuery =
  | { readonly peek: true; readonly stored: boolean }
  | { readonly entering: true }
  | { readonly after: number }
  | { readonly changedThings: readonly string[] }
  | { readonly eventIds: readonly string[] }
  | {
      readonly latest: number;
      readonly cited?: (journalId: string) => Promise<boolean>;
      /** Internal review reads the same admitted items, before recap pagination. */
      report?(item: Perception, frame: ScenePerception, source: PerceivedSource): void;
      readonly attempts?: true;
      readonly before?: number;
      readonly at?: string;
    };

type Snapshot = NonNullable<Awaited<ReturnType<PostgreSqlWorldOwnerReader["lookSnapshot"]>>>;
export interface ClaimedLook {
  stored: HydratedWorldOwner;
  resources: Snapshot["installed"];
  requests: Snapshot["requests"];
  news: NonNullable<Snapshot["news"]>;
  starts: ReturnType<import("./kept-looks.js").KeptLooks["newsStarts"]>;
}

/** The world's descriptions and speech, oldest first. */
export async function readGuestPerceptions(
  client: PostgreSqlClient,
  reader: PostgreSqlWorldOwnerReader,
  artifacts: ArtifactStore | undefined,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
  query?: GuestPerceptionQuery,
  history?: HistoryRequest,
  worldMedia?: string,
  subscription?: {
    stored: HydratedWorldOwner;
    outcomes: boolean;
    live: boolean;
    received(item: Perception & { eventIds: string[] }, position: number, outcome?: string): void;
  },
  claimed?: ClaimedLook,
) {
  const peek = query && "peek" in query;
  const again = query && !("entering" in query) && !("peek" in query) ? query : undefined;
  const follow = again && "after" in again ? again : undefined;
  const eventIds = again && "eventIds" in again ? again.eventIds : undefined;
  const { personaId, worldMembershipId } = context;
  if (!personaId || !worldMembershipId || context.callerKind !== "person")
    throw new AuthorizationRefusedError("only a visitor reads their perceptions here");
  const authorization = worldAuthorization(context);
  const page = again && "latest" in again ? again : undefined;
  const current =
    page && !scope.timelineId.startsWith("branch:")
      ? (await reader.stayStates(authorization, scope, [scope.spaceId])).get(scope.spaceId)
      : undefined;
  const stored =
    claimed?.stored ??
    subscription?.stored ??
    current ??
    (await reader.hydrate(authorization, scope));
  const place = { ...scope, partitionId: stored.partitionId, personaId, worldMembershipId };
  const head = stored.coveredHeadSequence;
  const acrossPlaces =
    (!again || follow) && stored.document.state.place && !isWorldWatcher(context);
  const mergePlaces = follow && acrossPlaces;
  const positions: { partition: string; sequence: string }[] = [];
  const position = claimed
    ? { ...claimed.requests.position, consumed: claimed.news.consumed, atJoin: claimed.news.atJoin }
    : await guestScenePosition(client, authorization, place);
  let { consumed, watchedFrom } = position;
  let latestPosition = { partitionId: stored.partitionId as string, sequence: 0n };
  if (page?.at && isWorldWatcher(context))
    throw new AuthorizationRefusedError("only players may revisit a look");
  // A watcher never joins: they perceive from their first look on.
  if (!claimed && consumed === null && isWorldWatcher(context)) {
    if (!peek || !query.stored)
      await advanceGuestScenePosition(client, authorization, place, head, true);
    consumed = head;
    watchedFrom = head;
  }
  // The first join normally precedes the unread range. An immediate warning or fire belongs to
  // that event, so include it until the ordinary feed cursor has consumed it.
  let pageable = false;
  let partitioned = false;
  let policies: import("@clockgrove/persistence").InstalledWorldResources | undefined;
  let entryPolicy: ReturnType<typeof visitorPolicyOf>;
  if (
    !isWorldWatcher(context) &&
    (page ||
      eventIds ||
      (!again &&
        consumed !== null &&
        ((query && "entering" in query && position.opening === null) ||
          (position.atJoin && stored.document.state.visitors?.some((body) => body.needs)))))
  ) {
    const installed =
      claimed?.resources ?? (await reader.installedResources(authorization, scope, "policies"));
    policies = installed;
    const decoded = installed.resources.map(({ content, path }) => decodeResource(content, path));
    entryPolicy = visitorPolicyOf(decoded);
    partitioned = !!behaviorPolicyOf(decoded)?.places;
    if (page && !page.at && !page.report && entryPolicy)
      pageable = await keepsNotebook(client, authorization, scope, entryPolicy.notebook);
  }
  if (
    !again &&
    consumed !== null &&
    position.atJoin &&
    (stored.document.state.elements?.fire ||
      entryPolicy?.playerNeeds?.dangers?.some((d) => d.warnings[0]?.afterMs === 0))
  )
    consumed -= 1n;
  // What a guest perceived begins at their join, or where they began to watch.
  const changedThings =
    again && "changedThings" in again ? new Set(again.changedThings) : undefined;
  let change: string | undefined;
  const after = again ? (watchedFrom ?? 0n) : consumed;
  const items: (Perception & { eventIds: string[] })[] = [];
  // Count only the player's own items from the start. New arrivals cannot shift an older page.
  let count = 0;
  // A grouped crossing still occupies its original position, including when seat notices
  // are interleaved after replay. Only presentation skips it.
  const repeats = new Set<(typeof items)[number]>();
  let delivered: number | undefined;
  const full = () =>
    (pageable && page?.before !== undefined && count >= page.before) ||
    (subscription && !subscription.live && !mergePlaces && follow
      ? delivered !== undefined && count > delivered
      : false);
  const evidence = new Map<string, Evidence>();
  const own = new Map<string, OwnCause>();
  const perceived: string[] = [];
  const heard: GuestSpeech[] = [];
  const through = follow || (page?.report && page.cited) || page?.at === "last" ? head : consumed;
  const read = async (
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    stored: HydratedWorldOwner,
    after: bigint,
    through: bigint,
    inStay = false,
  ) => {
    if (after >= stored.coveredHeadSequence || (page && after >= through)) return;
    // Each place has its own identity, scene state and event sequence.
    const history = page?.at
      ? historicalMoment<GuestSpeech>(
          page.at,
          {
            principalId: context.principalId,
            personaId: context.personaId!,
            worldMembershipId: context.worldMembershipId!,
          },
          page.latest,
        )
      : undefined;
    const complete = () => history?.complete() ?? full();
    let admitted = inStay || !again || watchedFrom !== null;
    let current: { id: string; origin: ReturnType<typeof residentOrigin> } | undefined;
    const { frames } = await readScenePerceptions(
      client,
      reader,
      context,
      {
        principalId: context.principalId,
        acknowledgedRevision: null,
        connectionVersion: 1,
        audience: { ...scope, privacyClass: "public_scene", interest: NO_SCENE_INTEREST },
      },
      {
        after,
        ...(inputs && { inputs }),
        ...(policies && { policies }),
        ...(replays && { stay: replays(stored.partitionId, after) }),
        stored,
        describe: false,
        cues: [],
        ...(artifacts && { artifacts }),
        worldMedia,
        guestEvidence: {
          countRepeats: !!follow,
          ...(page?.report && page.cited && { heardBeforeMute: page.cited }),
          ...(claimed && {
            claimed,
            lookResources: claimed.resources,
            muted: claimed.requests.muted,
          }),
          describeHearings: !!subscription && !subscription.outcomes && !subscription.live,
          ...(history && { replayed: history.replayed, hearing: history.hearing }),
          ...((page || inStay || follow || changedThings) && {
            page: {
              through: changedThings ? head : through,
              complete,
            },
          }),
          ...(eventIds && {
            replayed(event) {
              if (event.partitionSequence > through) return;
              const mine = ownAct(event, context);
              if (mine && (admitted || event.type === VISITOR_TRANSITION))
                own.set(guestCitation(event.eventId), {
                  text: mine,
                  cause: guestCause(event),
                  media: event.type === VISITOR_MEDIA,
                });
            },
            transition(_before, _at, event, onRound, asker) {
              current = { id: event.eventId, origin: residentOrigin(event, onRound, asker) };
            },
          }),
          joined(sequence) {
            if (changedThings || sequence <= through) admitted = true;
          },
          changed(text, ids) {
            if (admitted && changedThings && ids.some((id) => id && changedThings.has(id)))
              change = text;
          },
          perceived(frame, sequence, source, category, subject, said) {
            if (changedThings) return;
            if (!admitted || (again && !follow && sequence > through)) return;
            // Count only what this player perceived. Activity elsewhere cannot move their cursor.
            if (subscription?.outcomes && !source.outcome) return;
            if (follow && !mergePlaces) {
              count++;
              if (count <= follow.after || subscription?.live) return;
              if (source.repeatedCrossing || delivered !== undefined) return;
            }
            if (complete()) return;
            const seat = category === "game" && frame.reasonCode === "direct-target";
            if (seat && acrossPlaces) return;
            const speech = "speech" in frame ? frame.speech : undefined;
            const item: Perception = said
              ? {
                  category,
                  speech: {
                    speaker: {
                      id: said.id,
                      name: said.name,
                      ...nameReading(said),
                      kind: "inhabitant",
                    },
                    kind: "say",
                    text: said.text,
                  },
                }
              : speech
                ? {
                    category,
                    ...forOnePlayer(speech.kind),
                    speech: {
                      speaker:
                        source.residentSpeaker ??
                        publicVisitor(
                          history?.current() ?? stored.document.state,
                          speech.speakerPersonaId,
                        ),
                      kind: speech.kind,
                      text: speech.text,
                      ...forOnePlayer(speech.kind),
                    },
                  }
                : {
                    category:
                      category === HOLDING_ALONE
                        ? "holding"
                        : category === ROUND_ALONE
                          ? "round"
                          : category,
                    ...(seat ? { private: true as const } : forOnePlayer(category)),
                    text: frame.description,
                    ...("hearingCause" in frame && { hearingCause: frame.hearingCause }),
                    ...heardDoor(frame),
                    ...(source.hearing && { change: source.hearing }),
                    ...subject,
                  };
            if (page?.report) {
              page.report(item, frame, source);
              return;
            }
            const { eventId } = source;
            if (history) {
              history.perceived(eventId, "speech" in item ? item.speech : undefined);
              return;
            }
            const citation = eventIds || subscription ? guestCitation(eventId) : eventId;
            if (mergePlaces) {
              positions.push({ partition: stored.partitionId, sequence: String(sequence) });
              const entry = { ...item, eventIds: [citation] };
              items.push(entry);
              if (source.repeatedCrossing) repeats.add(entry);
              return;
            }
            if (subscription) {
              delivered = count;
              subscription.received({ ...item, eventIds: [citation] }, count, source.outcome);
              return;
            }
            if (eventIds) {
              // A public description of the same event must not displace a personal injury.
              if (!evidence.get(citation)?.injury)
                evidence.set(citation, {
                  injury: frame.resolverVersion === HARM_RESOLVER,
                  visible: { ...item, eventId: citation },
                  cause: guestCause(source),
                  origin:
                    frame.detailLevel === "full" && current?.id === eventId && !isNotice(category)
                      ? current.origin
                      : undefined,
                  reasonCode: frame.reasonCode,
                  modality: frame.modality,
                });
            } else {
              items.push({ ...item, eventIds: [citation] });
              if (page) {
                latestPosition = { partitionId: stored.partitionId, sequence };
                count++;
                if (items.length > page.latest) items.shift();
                return;
              }
              if ("speech" in item) heard.push(item.speech);
              // Plain text carries no mark, so what is for this guest alone is told by its item only.
              else if (!item.private) perceived.push(item.text);
            }
          },
        },
      },
    );
    if (!again && frames.some((frame) => frame.type === "perception_gap"))
      perceived.unshift("Some of what happened here passed you by.");
    const selected = history?.result();
    const look =
      selected &&
      (await new PostgreSqlCommandOwner(client, undefined, undefined, reader).pastLook(
        scope,
        context,
        {
          ...stored,
          coveredHeadSequence: selected.through,
          document: { ...stored.document, state: selected.state },
        },
      ));
    return look && selected ? { ...look, speech: selected.speech } : undefined;
  };
  let past: Awaited<ReturnType<typeof read>>;
  const seatsOnly = mergePlaces && subscription?.outcomes;
  const stays =
    (mergePlaces && !seatsOnly) || ((page || eventIds) && partitioned)
      ? await playerStays(client, authorization, place)
      : [];
  let inputs: SceneInputs | undefined;
  let replays: Awaited<ReturnType<typeof stayHistory>> | undefined;
  if (stays.length) {
    const states = await reader.stayStates(authorization, scope, [
      ...new Set(stays.map((s) => s.spaceId).filter((id) => id !== scope.spaceId)),
    ]);
    const visited = stays.map((stay) => {
      const state = stay.spaceId === scope.spaceId ? stored : states.get(stay.spaceId);
      if (!state) throw new Error("Missing visited place");
      return { stay, state };
    });
    if (policies)
      inputs = await sceneInputs(
        client,
        context,
        scope,
        visited.map(({ stay, state }) => ({ ...scope, ...stay, partitionId: state.partitionId })),
        await reader.installedFacts(authorization, scope, policies),
      );
    if (!stored.packContentHash) throw new Error("Missing stay pack");
    replays = await stayHistory(
      client,
      authorization,
      scope,
      stored.packContentHash,
      visited.map(({ stay, state }) => ({
        partitionId: state.partitionId,
        after: stay.from - 1n,
        through: stay.through ?? through ?? state.coveredHeadSequence,
      })),
      undefined,
      artifacts,
    );
    // A last look belongs to the latest stay with a visible scene. No
    // earlier look can replace it, and no act or page is returned with it.
    if (page?.at === "last") visited.reverse();
    for (const { stay, state } of visited) {
      if (full() || past) break;
      const there = { ...scope, spaceId: stay.spaceId };
      const visitor = {
        ...context,
        spaceId: stay.spaceId,
        personaId: stay.personaId,
        worldMembershipId: stay.worldMembershipId,
      };
      const local = stay.spaceId === scope.spaceId;
      const end = stay.through ?? (local ? through : null);
      if (end === null || end < stay.from) continue;
      past = (await read(there, visitor, state, stay.from - 1n, end, true)) ?? past;
    }
  } else if (!seatsOnly && through !== null && after !== null) {
    if (
      page &&
      !scope.timelineId.startsWith("branch:") &&
      stored.packContentHash &&
      after < through
    ) {
      replays = await stayHistory(
        client,
        authorization,
        scope,
        stored.packContentHash,
        [{ partitionId: place.partitionId, after, through }],
        undefined,
        artifacts,
      );
      if (policies)
        inputs = await sceneInputs(
          client,
          context,
          scope,
          [place],
          await reader.installedFacts(authorization, scope, policies),
        );
    }
    past = await read(scope, context, stored, after, through);
  }
  // A crossing changes the membership that names the same player. Recheck the
  // seat against that identity for both unread looks and independent replay.
  function notice(row: {
    fact: unknown;
    membership_id: string;
    persona_id: string;
    event_id: string;
  }) {
    const fact = gameFactOf(row.fact);
    const ending =
      fact &&
      gameEndingFor(fact, {
        principalId: context.principalId,
        worldMembershipId: row.membership_id,
        personaId: row.persona_id,
      });
    if (!ending) return;
    return {
      item: {
        category: "game",
        private: true as const,
        text: gameNotice(ending),
        eventIds: [subscription ? guestCitation(row.event_id) : row.event_id],
      },
      outcome: ending.result === "win" ? "won" : "ended",
    };
  }
  if (mergePlaces) {
    const notices = await replayGuestEndings(client, authorization, place, head, positions);
    let inserted = 0;
    const outcomes = new Map<number, string>();
    for (const row of notices) {
      const result = notice(row);
      if (!result) continue;
      const index = row.preceding + inserted++;
      outcomes.set(index, result.outcome);
      items.splice(index, 0, result.item);
    }
    count = items.length;
    let kept = 0;
    for (let index = follow.after; index < count; index++) {
      const item = items[index]!;
      if (repeats.has(item)) continue;
      if (subscription) {
        subscription.received(item, index + 1, outcomes.get(index));
        break;
      }
      items[kept++] = item;
    }
    items.length = kept;
    for (const item of items) {
      if ("speech" in item) heard.push(item.speech);
      else if (!item.private) perceived.push(item.text);
    }
  }
  // A player coming back to a quiet room still visited. A watcher has no player history.
  if (
    !peek &&
    !again &&
    consumed !== null &&
    (consumed < head || (consumed === head && !isWorldWatcher(context)))
  ) {
    const player = { principalId: context.principalId, personaId, worldMembershipId };
    const notices = claimed
      ? acrossPlaces
        ? claimed.news.notices
        : []
      : await advanceGuestScenePosition(
          client,
          authorization,
          place,
          head,
          false,
          acrossPlaces ? player : undefined,
        );
    for (const row of notices) {
      const result = notice(row);
      if (result) items.push(result.item);
    }
  }
  if (page && !page.report && !isWorldWatcher(context))
    await recordGuestVisit(client, authorization, scope);
  const attempts =
    page?.attempts && !isWorldWatcher(context)
      ? await visitorAttempts(client, authorization, place, page.latest, stays.length > 0)
      : [];
  let opening =
    page && !page.at && !isWorldWatcher(context) ? (position.opening ?? undefined) : undefined;
  const premise = entryPolicy?.opening;
  if (claimed) opening = claimed.news.opening;
  else if (
    query &&
    "entering" in query &&
    position.opening === null &&
    premise !== undefined &&
    (await claimGuestOpening(client, authorization, place, premise))
  )
    opening = premise;
  return {
    version: 1 as const,
    perceived,
    speech: heard,
    items,
    ...(history && (await playerHistory(client, authorization, scope, history, latestPosition))),
    ...(attempts.length && { attempts }),
    ...(follow && { next: Math.max(count, follow.after) }),
    ...(past && { past }),
    ...(pageable && count > items.length && { earlier: String(count - items.length) }),
    ...(opening !== undefined && { opening }),
    ...(change && { change }),
    ...(eventIds && openEvents(evidence, own, eventIds)),
  };
}

export interface VisitorEventQuery {
  name: string;
  cursor: string | null;
  maxEvents: number;
}

interface VisitorPosition {
  scene: string;
  place: string;
  people: string[];
}

const cursorType = "clockgrove-visitor-events+jwt";
const encoder = new TextEncoder();
const digest = (value: unknown) => sha256Hex(encoder.encode(JSON.stringify(value)));

export async function readVisitorPage(
  client: PostgreSqlClient,
  reader: PostgreSqlWorldOwnerReader,
  artifacts: ArtifactStore | undefined,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
  { name, cursor, maxEvents }: VisitorEventQuery,
  secret: string | undefined,
  worldMedia?: string,
) {
  const { personaId, worldMembershipId, principalId } = context;
  if (
    !secret ||
    !personaId ||
    !worldMembershipId ||
    ![
      "visitor.media",
      "visitor.perception",
      "visitor.outcome",
      "visitor.speech",
      "visitor.arrived",
      "visitor.left",
      "visitor.place",
    ].includes(name) ||
    !Number.isSafeInteger(maxEvents) ||
    maxEvents < 1 ||
    maxEvents > 1000
  )
    throw new AuthorizationRefusedError("visitor events refused");
  const personal =
    name === "visitor.perception" || name === "visitor.outcome" || name === "visitor.media";
  // Players keep their principal when a crossing changes their place membership.
  const subject = personal
    ? digest([name, scope.tenantId, scope.worldId, scope.timelineId, principalId])
    : digest([name, scope, principalId, worldMembershipId, personaId]);
  const key = encoder.encode(secret);
  let previous: VisitorPosition | undefined;
  if (cursor !== null) {
    try {
      const { payload } = await jwtVerify<VisitorPosition>(cursor, key, {
        algorithms: ["HS256"],
        typ: cursorType,
        subject,
      });
      previous = payload;
    } catch {
      throw new AuthorizationRefusedError("visitor cursor refused");
    }
  }
  const { look, stored } = await new PostgreSqlCommandOwner(
    client,
    undefined,
    undefined,
    reader,
  ).lookWithState(scope, context);
  if (!look.ok) throw new AuthorizationRefusedError("visitor unavailable");
  if (personal) {
    // The SDK attaches the new cursor only to the last occurrence of a batch.
    // Give each item its own checkpoint, including siblings of one journal event.
    const events: { eventId: string; timestamp: string; data: Record<string, unknown> }[] = [];
    const page = async (scene: string, hasMore: boolean) => {
      const next = await new SignJWT({ scene })
        .setSubject(subject)
        .setProtectedHeader({ alg: "HS256", typ: cursorType })
        .sign(key);
      return { events, cursor: next, truncated: false, hasMore };
    };
    if (name === "visitor.media") {
      const { position, clip, hasMore } = await worldMediaStore(
        (run) => run(client),
        scope,
        0,
      ).readyTurn(scope.timelineId, JSON.stringify([principalId, personaId]), previous?.scene);
      if (clip)
        events.push({
          eventId: digest([subject, clip]),
          timestamp: nowDate().toISOString(),
          data: { clip },
        });
      return page(position, hasMore);
    }
    const after = Number(previous?.scene ?? 0);
    let receivedPosition: number | undefined;
    const read = await readGuestPerceptions(
      client,
      reader,
      artifacts,
      scope,
      context,
      { after },
      undefined,
      worldMedia,
      {
        stored,
        outcomes: name === "visitor.outcome",
        live: !previous,
        received(item, position, outcome) {
          if (!previous || events.length) return;
          receivedPosition = position;
          events.push({
            eventId: digest([subject, position, item.eventIds]),
            timestamp: nowDate().toISOString(),
            data: name === "visitor.outcome" ? { outcome } : item,
          });
        },
      },
    );
    const scene = receivedPosition ?? read.next!;
    return page(String(scene), scene < read.next!);
  }
  const authorization = worldAuthorization(context);
  const attachment = {
    principalId,
    acknowledgedRevision: null,
    connectionVersion: 1 as const,
    audience: { ...scope, privacyClass: "public_scene" as const, interest: NO_SCENE_INTEREST },
  };
  const request = { stored, describe: false, cues: [], ...(artifacts && { artifacts }) };
  const transitions: { scene: string; personId: string; arrived: boolean }[] = [];
  const residents = new Map<string, { speakerId: string; text: string }>();
  const feed = await readScenePerceptions(client, reader, context, attachment, {
    ...((name === "visitor.arrived" || name === "visitor.left") && {
      onVisibleTransition(scene: string, personId: string, arrived: boolean) {
        transitions.push({ scene, personId, arrived });
      },
    }),
    onResidentSpeech(scene, speakerId, text) {
      residents.set(scene, { speakerId, text });
    },
    ...request,
    ...(previous && { cursor: previous.scene }),
  });
  if (!feed.cursor) throw new AuthorizationRefusedError("visitor perceptions unavailable");
  // Only weather bands exposed in public_scene (observation.ts), never its advancing clock.
  const { weather, environment } = stored.document.state;
  const position: VisitorPosition = {
    scene: feed.cursor,
    place: digest([
      look.spaceId,
      look.name,
      look.description,
      look.exits,
      look.enterable,
      weather.rainIntensity,
      environment?.lightBand,
      environment?.temperatureBand,
    ]),
    people: [],
  };
  const events: { eventId: string; timestamp: string; data: Record<string, unknown> }[] = [];
  const timestamp = nowDate().toISOString();
  const emit = (id: string, data: Record<string, unknown>) =>
    events.push({ eventId: digest([name, id, data]), timestamp, data });
  let hasMore = false;
  const truncated = feed.frames.some((frame) => frame.type === "perception_gap");
  if (name === "visitor.speech") {
    for (const frame of feed.frames) {
      if (frame.type !== "perception") continue;
      const resident = residents.get(frame.cursor);
      const speech = "speech" in frame ? frame.speech : undefined;
      if (!speech && !resident) continue;
      if (events.length === maxEvents) {
        hasMore = true;
        break;
      }
      emit(
        frame.cursor,
        resident
          ? { kind: "say", ...resident }
          : {
              kind: speech!.kind,
              text: speech!.text,
              speakerId: speech!.speakerPersonaId,
              ...forOnePlayer(speech!.kind),
            },
      );
      position.scene = frame.cursor;
    }
    if (!hasMore) position.scene = feed.cursor;
  } else if (name === "visitor.place") {
    if (previous && previous.place !== position.place) emit(feed.cursor, { placeId: look.spaceId });
  } else {
    const { room } = await readScenePerceptions(client, reader, context, attachment, {
      ...request,
      presence: true,
    });
    if (!room || room.spaceId !== look.spaceId)
      throw new AuthorizationRefusedError("visitor room unavailable");
    const visitors = room.canSeeVisitors
      ? await presentVisitors(
          client,
          authorization,
          { ...scope, partitionId: stored.partitionId, personaId, worldMembershipId },
          visitorsOf(stored.document.state)
            .standing(look.spaceId)
            .filter(
              (body) =>
                body.personaId !== personaId &&
                !screenedByCover(stored.document.state, look.spaceId, body.coverId),
            ),
        )
      : [];
    const people = [...visitors, ...room.inhabitants.map((person) => person.id)].sort();
    position.people = people;
    if (previous) {
      const arriving = name === "visitor.arrived";
      const before = new Set(previous.people);
      // Consume both directions, even for a one-direction subscription. The final roster
      // then accounts only for other changes in sight (inhabitants, light or our own move).
      let through = previous.scene;
      for (const { scene, personId, arrived } of transitions) {
        if (arriving === arrived) {
          if (events.length === maxEvents) {
            hasMore = true;
            position.scene = through;
            break;
          }
          emit(scene, { personId });
        }
        if (arrived) before.add(personId);
        else before.delete(personId);
        through = scene;
      }
      if (!hasMore) {
        const current = new Set(people);
        for (const personId of arriving ? people : before) {
          if (arriving ? before.has(personId) : current.has(personId)) continue;
          if (events.length === maxEvents) {
            hasMore = true;
            break;
          }
          emit(feed.cursor, { personId });
          if (arriving) before.add(personId);
          else before.delete(personId);
        }
      }
      if (hasMore) position.people = [...before];
    }
  }
  // Only the server may supply a previous roster or a scene position to replay.
  const next = await new SignJWT({ ...position })
    .setSubject(subject)
    .setProtectedHeader({ alg: "HS256", typ: cursorType })
    .sign(key);
  return { events, cursor: next, truncated, hasMore };
}
