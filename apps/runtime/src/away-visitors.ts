import {
  type ArtifactStore,
  decodeVisitorSpeech,
  decodeVisitorTransition,
  type RuntimeAuthorizationContext,
  type StoredEvent,
  VISITOR_SPEECH,
  VISITOR_TRANSITION,
  type WorldAuthorizationPort,
} from "@clockgrove/application";
import {
  type BrowserScope,
  type EventId,
  FLASHBACK_BOUNDS,
  type SpaceId,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { perceptionPolicyOf, placeAfter, placeBefore, visitorsOf } from "@clockgrove/kernel";
import type { InstalledWorldResources, PostgreSqlClient } from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { sceneHistory } from "./scene-perception-history.js";
import { hearsResident, perceivesVisitor, visitorSpeechAt } from "./scene-perceptions.js";

interface VisitorLine {
  readonly category: "movement" | "routine";
  readonly visitorMovement?: string;
  readonly text: string;
}

const verbs = { say: "said", emote: "emoted", whisper: "whispered" };

export async function awayVisitors(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: BrowserScope,
  rows: readonly { event: StoredEvent; spaceId: SpaceId }[],
  installed: InstalledWorldResources,
  artifacts: ArtifactStore | undefined,
  context: TrustedExecutionContext,
  memberships: WorldAuthorizationPort | undefined,
) {
  const lines = new Map<EventId, VisitorLine>();
  const visits = rows.filter(
    ({ event }) =>
      (event.type === VISITOR_TRANSITION || event.type === VISITOR_SPEECH) &&
      event.principalId !== authorization.principalId &&
      event.attribution.personaId,
  );
  if (!visits.length) return lines;
  const policy = perceptionPolicyOf(
    installed.resources.map(({ id, version, content, path }) => ({
      id,
      version,
      value: decodeResource(content, path),
    })),
  );
  for (const group of Map.groupBy(visits, ({ event, spaceId }) =>
    JSON.stringify([event.partitionId, spaceId]),
  ).values()) {
    const first = group[0]!;
    const route = { ...scope, spaceId: first.spaceId, partitionId: first.event.partitionId };
    const member =
      route.spaceId === scope.spaceId
        ? {
            principalId: context.principalId,
            personaId: context.personaId,
            membershipId: context.worldMembershipId,
            banned: false,
          }
        : await memberships?.resolveWorld(authorization.principalId, route);
    if (!member || member.banned || !member.personaId || !member.membershipId) continue;
    const listener = {
      principalId: member.principalId,
      personaId: member.personaId,
      worldMembershipId: member.membershipId,
    };
    // Where the listener stood, and what of the act reached them, is in the state each act left. A
    // history gap cannot establish either.
    const visited = new Map(group.map(({ event }) => [event.eventId, event]));
    const positions = group
      .map(({ event }) => event.partitionSequence)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (let start = 0; start < positions.length; ) {
      const after = positions[start]! - 1n;
      let head = positions[start++]!;
      const nextCandidate = start;
      while (
        start < positions.length &&
        positions[start]! - after <= BigInt(FLASHBACK_BOUNDS.catchUpEvents)
      )
        head = positions[start++]!;
      for await (const entry of sceneHistory(
        client,
        authorization,
        route,
        installed.contentHash,
        after,
        head,
        {
          firstEventIsVisitor: true,
          describe: false,
          cues: [],
          ...(artifacts ? { artifacts } : {}),
        },
      )) {
        if (!entry) {
          // A snapshot later in this window may cover the next candidate.
          start = nextCandidate;
          break;
        }
        const event = visited.get(entry.event.eventId);
        if (!event) continue;
        const { state } = entry;
        const spaceId = visitorsOf(state).body(listener)?.spaceId ?? route.spaceId;
        const told = lineOf(event, spaceId, listener);
        if (!told) continue;
        const { line, modality, speaker } = told;
        const anchor = {
          observerId: `scene:${listener.personaId}`,
          spaceId,
          ceiling: "full",
        } as const;
        if (
          !policy ||
          modality === undefined ||
          (speaker === undefined
            ? perceivesVisitor(state, policy, anchor, event.eventId, modality)
            : hearsResident(state, policy, anchor, speaker, event.eventId))
        )
          lines.set(event.eventId, line);
      }
    }
  }
  return lines;
}

interface ToldLine {
  readonly line: VisitorLine;
  /** The sense it takes; none for words whispered to the listener. */
  readonly modality?: "sight" | "sound";
  readonly speaker?: string | undefined;
}

/** What a listener in `spaceId` is told of an act of someone else's, if it is any of theirs. */
function lineOf(
  event: StoredEvent,
  spaceId: SpaceId,
  listener: Parameters<typeof visitorSpeechAt>[2],
): ToldLine | undefined {
  const persona = event.attribution.personaId!;
  if (event.type === VISITOR_SPEECH) {
    const speech = decodeVisitorSpeech(event);
    if (!visitorSpeechAt(speech, spaceId, listener)) return undefined;
    const { kind, text, speakerActorId: speaker } = speech;
    const line = {
      category: "routine",
      text: `${speaker ?? persona} ${verbs[kind]}: ${text}`,
    } as const;
    return kind === "whisper"
      ? { line }
      : { line, speaker, modality: kind === "say" ? "sound" : "sight" };
  }
  const visit = decodeVisitorTransition(event);
  const action =
    placeAfter(visit) === spaceId
      ? visit.kind === "joined"
        ? "joined"
        : "moved into"
      : placeBefore(visit) === spaceId
        ? "left"
        : undefined;
  return (
    action && {
      modality: "sight",
      line: {
        category: "movement",
        text: `${persona} ${action} ${spaceId}.`,
        visitorMovement: JSON.stringify([
          event.partitionId,
          event.principalId,
          event.attribution.worldMembershipId,
          persona,
          action,
          spaceId,
        ]),
      },
    }
  );
}
