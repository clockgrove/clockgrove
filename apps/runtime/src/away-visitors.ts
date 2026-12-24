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
import { perceptionPolicyOf, placeAfter, placeBefore } from "@clockgrove/kernel";
import {
  type InstalledWorldResources,
  type PostgreSqlClient,
  sceneVisitorAnchors,
} from "@clockgrove/persistence";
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
    const rooms = await sceneVisitorAnchors(
      client,
      authorization,
      { ...route, ...listener },
      group.map(({ event }) => event.partitionSequence),
    );
    const pending = new Map<
      EventId,
      {
        line: VisitorLine;
        spaceId: SpaceId;
        modality: "sight" | "sound";
        speaker?: string | undefined;
      }
    >();
    for (const { event } of group) {
      const persona = event.attribution.personaId!;
      const spaceId = rooms.get(event.partitionSequence) ?? route.spaceId;
      let line: VisitorLine;
      let modality: "sight" | "sound" = "sight";
      let speaker: string | undefined;
      if (event.type === VISITOR_SPEECH) {
        const speech = decodeVisitorSpeech(event);
        if (!visitorSpeechAt(speech, spaceId, listener)) continue;
        speaker = speech.speakerActorId;
        line = {
          category: "routine",
          text: `${speaker ?? persona} ${verbs[speech.kind]}: ${speech.text}`,
        };
        if (speech.kind === "whisper") {
          lines.set(event.eventId, line);
          continue;
        }
        if (speech.kind === "say") modality = "sound";
      } else {
        const visit = decodeVisitorTransition(event);
        const action =
          placeAfter(visit) === spaceId
            ? visit.kind === "joined"
              ? "joined"
              : "moved into"
            : placeBefore(visit) === spaceId
              ? "left"
              : undefined;
        if (!action) continue;
        line = {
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
        };
      }
      if (!policy) lines.set(event.eventId, line);
      else pending.set(event.eventId, { line, spaceId, modality, speaker });
    }

    // Replay only the page's sensory candidates. A history gap cannot establish full detail.
    if (!policy || !pending.size) continue;
    const positions = group
      .filter(({ event }) => pending.has(event.eventId))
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
        const { event, state } = entry;
        const match = pending.get(event.eventId);
        if (!match) continue;
        const anchor = {
          observerId: `scene:${listener.personaId}`,
          spaceId: match.spaceId,
          ceiling: "full",
        } as const;
        if (
          match.speaker === undefined
            ? perceivesVisitor(state, policy, anchor, event.eventId, match.modality)
            : hearsResident(state, policy, anchor, match.speaker, event.eventId)
        )
          lines.set(event.eventId, match.line);
      }
    }
  }
  return lines;
}
