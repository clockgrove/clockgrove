import {
  AuthorizationRefusedError,
  decodeVisitorHearing,
  decodeVisitorSense,
  decodeVisitorSpeech,
  decodeVisitorTransition,
  installedWorldBehaviorPack,
  usesVisitorSenses,
  VISITOR_HEARING,
  VISITOR_SENSE,
  VISITOR_USE,
  type VisitorUsePayload,
} from "@clockgrove/application";
import type {
  SceneConnectionAttachment,
  SceneCueKind,
  ScenePerception,
  ScenePerceptionGap,
  SceneSpaceDescription,
  SpaceId,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { fixedPoint, type WorldBehaviorPolicy, type WorldState } from "@clockgrove/domain";
import {
  CANDIDATE_SOURCES,
  emptyVisitorSenses,
  lookAsVisitor,
  PERCEIVABLE_EVENT_TYPES,
  PERCEPTION_EVENT_VERSION,
  type PerceptionAnchor,
  type PerceptionSourceEvent,
  type Possession,
  perceptionPolicyOf,
  replayVisitorSense,
  resolveAnchoredPerception,
  resolveAudience,
  type SoundHearing,
  sha256Hex,
  type VisitorMap,
  type VisitorObserver,
  visitorDark,
  type WorldPerceptionPolicy,
} from "@clockgrove/kernel";
import {
  type PostgreSqlClient,
  type PostgreSqlWorldOwnerReader,
  scenePossessions,
  sceneVisitorAnchor,
  sceneVisitorHearings,
  sceneVisitorSenses,
} from "@clockgrove/persistence";
import {
  decodeResource,
  describePerception,
  parseVisitorPolicy,
  VISITOR_POLICY_TYPE,
  type VisitorPolicy,
} from "@clockgrove/world-pack-sdk";
import { now } from "./clock.js";
import { OBSERVE_GRANT } from "./inspector.js";
import type { SceneCueHint } from "./scene-cues.js";
import type { SceneFeedRequest, SceneFeedResult } from "./scene-feed.js";
import { sceneHistory, sceneStateAt } from "./scene-perception-history.js";
import { sceneSurfaces } from "./scene-surfaces.js";
import { assertWorldCommandContext } from "./world-commands.js";

export type { SceneFeedStart } from "./scene-perception-history.js";

const windowSize = 128n;
const speechDescriptions = {
  say: "A visitor speaks.",
  emote: "A visitor gestures.",
  whisper: "A visitor whispers to you.",
};

const gap: ScenePerceptionGap = { protocolVersion: 1, type: "perception_gap" };

// Without a visitor map use the same public labels and archetypes as livingSceneOf.
function sceneLabels(state: WorldState, spaceId: SpaceId): VisitorMap {
  return {
    entrySpaceId: spaceId,
    spaces: [{ id: spaceId, name: spaceId, description: `You are in ${spaceId}.`, exits: [] }],
    entities: state.entities
      .filter((entity) => entity.spaceId === spaceId)
      .map(({ objectId, archetypeId }) => ({
        id: objectId,
        name: objectId,
        description: archetypeId,
      })),
  };
}

export function describeRoom(
  state: WorldState,
  spaceId: SpaceId,
  policy: VisitorPolicy | undefined,
  possessions: readonly Possession[],
  behavior?: WorldBehaviorPolicy,
  observer?: VisitorObserver,
): SceneSpaceDescription | undefined {
  const room = lookAsVisitor(
    policy ?? sceneLabels(state, spaceId),
    spaceId,
    state,
    possessions,
    observer,
  );
  if (!room.ok) return;
  const surfaces = sceneSurfaces(behavior, state, [], new Set(room.entities.map((e) => e.id)));
  const moving = new Set(
    state.entities.filter((e) => e.movement?.status === "active").map((e) => e.objectId),
  );
  return {
    protocolVersion: 1,
    type: "space_description",
    spaceId,
    name: room.name,
    description: room.description,
    exits: room.exits.map(({ name, to }) => ({ name, to })),
    entities: room.entities.map((entity) => {
      const visibleState = moving.has(entity.id) ? ["Moving."] : [];
      for (const zone of surfaces?.zones ?? []) {
        if (zone.host.kind !== "object" || zone.host.objectId !== entity.id) continue;
        for (const channel of zone.channels) visibleState.push(...channel.bands);
        if (zone.marks.length) visibleState.push("Marked.");
      }
      return { id: entity.id, name: entity.name, description: entity.description, visibleState };
    }),
  };
}

// Scene perception descriptions are limited to 4096 UTF-16 units on the wire.
function caption(description: string, suffix = "") {
  const available = 4096 - suffix.length;
  if (description.length > available)
    description = `${description
      .slice(0, available - 1)
      .replace(/[\uD800-\uDBFF]$/u, "")
      .trimEnd()}…`;
  return description + suffix;
}

const captions: Record<SceneCueKind, string> = {
  sound: "You hear a sound.",
  footstep: "You hear footsteps.",
  splash: "You hear a splash.",
  particle: "You see a burst of particles.",
  emote: "You see a gesture.",
  hover_hint: "You notice a hint.",
  animation_transition: "You see movement.",
};

const perceivable = new Set<string>(PERCEIVABLE_EVENT_TYPES);

// Resolve public cues, roster entries and visitor speech at the observer’s anchor.
function senseSubject(
  state: WorldState,
  policy: WorldPerceptionPolicy,
  anchor: PerceptionAnchor,
  subject: WorldState["entities"][number] | undefined,
  eventId: string,
  modality: "sound" | "sight",
  type: "object.created" | typeof VISITOR_USE = "object.created",
) {
  const target = subject ?? visitorAtOrigin(state, anchor);
  const source = subject ? state : { ...state, entities: [...state.entities, target] };
  return resolveAudience(
    {
      version: PERCEPTION_EVENT_VERSION,
      type,
      eventId,
      modality,
      sourceRevision: state.revision,
      spaceId: target.spaceId,
      actorId: null,
      targetId: target.objectId,
      regionIds: [],
    },
    source,
    policy.policy,
    {
      anchor,
      ...(policy.soundExits === undefined
        ? {}
        : {
            soundNeighbors: new Set(
              Object.hasOwn(policy.soundExits, target.spaceId)
                ? policy.soundExits[target.spaceId]
                : [],
            ),
          }),
    },
  );
}

function hasFullDetail(result: ReturnType<typeof senseSubject>, observerId: string) {
  return (
    result.ok &&
    result.value.perceptions.some(
      (item) => item.observerId === observerId && item.detailLevel === "full",
    )
  );
}

// Visitors share the reader's room origin. Give the resolver a read-only target
// there, so even a room without physical entities uses the installed sensory rules.
function visitorAtOrigin(state: WorldState, anchor: PerceptionAnchor) {
  const reference = state.entities.find((entity) => entity.spaceId === anchor.spaceId)?.pose;
  return {
    objectId: `visitor:${anchor.observerId}`,
    spaceId: anchor.spaceId,
    pose: {
      frameId: reference?.frameId ?? anchor.spaceId,
      frameVersion: reference?.frameVersion ?? 1,
      coordinates: reference?.coordinates.map(() => 0n) ?? [0n, 0n],
    },
  };
}

function senseCue(
  state: WorldState,
  source: PerceptionSourceEvent | undefined,
  policy: WorldPerceptionPolicy,
  anchor: PerceptionAnchor,
  cue: SceneCueHint,
  modality: "sound" | "sight",
  visitor?: VisitorObserver & { readonly policy: VisitorMap },
): ReturnType<typeof resolveAnchoredPerception> {
  // A crossing leaves the mover at the segment origin until settlement.
  if (cue.pose && cue.objectId) {
    const { frameId, frameVersion, coordinates } = cue.pose;
    const mover = state.entities.find((e) => e.objectId === cue.objectId);
    if (
      !mover ||
      mover.pose.frameId !== frameId ||
      mover.pose.frameVersion !== frameVersion ||
      coordinates.length !== mover.pose.coordinates.length
    )
      return;
    const [x, y, z] = coordinates.map((value) => fixedPoint(BigInt(value)));
    if (x === undefined || y === undefined) return;
    const pose: typeof mover.pose = {
      frameId,
      frameVersion,
      coordinates: z === undefined ? [x, y] : [x, y, z],
    };
    state = {
      ...state,
      entities: state.entities.map((e) => (e === mover ? { ...mover, pose } : e)),
    };
  }
  // A directed or excluded event must never acquire a second, public route via its cue.
  if (source && perceivable.has(source.kernelEvent.type))
    return resolveAnchoredPerception(
      state,
      source,
      {
        ...policy,
        modalities: { ...policy.modalities, [source.kernelEvent.type]: modality },
      },
      anchor,
      visitor,
    );
  if (anchor.ceiling === "none") return;
  const subject = state.entities.find((entity) =>
    cue.objectId === undefined
      ? entity.spaceId === anchor.spaceId
      : entity.objectId === cue.objectId,
  );
  if (!subject || cue.sourceEventId === undefined) return;
  // A public cue appears at its subject, or the room's first entity for weather,
  // just as positionedCues places it. The positioning reference isn't a participant.
  const result = senseSubject(
    state,
    policy,
    anchor,
    subject,
    cue.sourceEventId,
    modality,
    source ? "object.created" : VISITOR_USE,
  );
  if (!result.ok) return;
  const sensed = result.value.perceptions.find((p) => p.observerId === anchor.observerId);
  const reason = result.value.reasons.find(
    (r) => r.observerId === anchor.observerId && r.observerKind === "actor",
  );
  if (!sensed || reason?.outcome !== "included") return;
  return {
    reasonCode: reason.code,
    resolverVersion: result.value.resolverVersion,
    detailLevel: anchor.ceiling === "reduced" ? "reduced" : sensed.detailLevel,
    modality: sensed.modality,
    spaceId: anchor.spaceId,
    simulationTime: source?.kernelEvent.simulationTime ?? state.simulationTime,
  };
}

export async function readScenePerceptions(
  client: PostgreSqlClient,
  reader: PostgreSqlWorldOwnerReader,
  context: TrustedExecutionContext,
  attachment: SceneConnectionAttachment,
  request: SceneFeedRequest,
): Promise<SceneFeedResult> {
  const { audience } = attachment;
  const { worldMembershipId, personaId, principalId, tenantId } = context;
  assertWorldCommandContext(context, audience, OBSERVE_GRANT);
  if (
    principalId !== attachment.principalId ||
    !context.privacyCeiling.allowedCategories.includes("public_scene")
  )
    throw new AuthorizationRefusedError("scene principal refused");
  if (!worldMembershipId || !personaId) return { frames: [] };
  const authorization = {
    tenantId,
    principalId,
    privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
  };
  const installed = await reader.installedResources(
    authorization,
    audience,
    request.describe ? ["policies", "archetypes"] : "policies",
  );
  const resources = installed.resources
    .filter((r) => r.kind === "policies")
    .map(({ id, version, content, path }) => ({
      id,
      version,
      value: decodeResource(content, path),
    }));
  const policy = perceptionPolicyOf(resources);
  const declared = resources.find(
    ({ value }) =>
      typeof value === "object" &&
      value !== null &&
      "type" in value &&
      value.type === VISITOR_POLICY_TYPE,
  );
  const visitors = declared ? parseVisitorPolicy(declared.value) : undefined;
  if (!policy && !visitors && !request.describe) return { disabled: true, frames: [] };
  const stored = request.stored ?? (await reader.hydrate(authorization, audience));
  if (stored.packContentHash !== installed.contentHash)
    throw new AuthorizationRefusedError("scene pack changed");
  const head = stored.coveredHeadSequence;
  const scope = { ...audience, partitionId: stored.partitionId };
  const visitorScope = { ...scope, worldMembershipId, personaId };
  const sensesAt = (through: bigint) =>
    visitors && usesVisitorSenses(visitors)
      ? sceneVisitorSenses(client, authorization, visitorScope, through)
      : emptyVisitorSenses;
  const anchorAt = async (through: bigint) =>
    visitors
      ? ((await sceneVisitorAnchor(client, authorization, visitorScope, through)) ??
        audience.spaceId)
      : audience.spaceId;
  const state = stored.document.state;
  if (request.presence !== undefined) {
    const through = request.presenceThrough ?? head;
    const spaceId = await anchorAt(through);
    const state =
      through === head || !visitors || !usesVisitorSenses(visitors)
        ? stored.document.state
        : await sceneStateAt(
            client,
            authorization,
            scope,
            stored.packContentHash,
            through,
            request,
          );
    if (!state) return { frames: [], room: { spaceId, canSeeVisitors: false, inhabitants: [] } };
    const map = visitors ?? sceneLabels(state, spaceId);
    const place = map.spaces.find((entry) => entry.id === spaceId);
    if (!place || place.denyEntry !== undefined) return { frames: [] };
    const senses = await sensesAt(through);
    if (visitorDark(map, spaceId, state, senses))
      return { frames: [], room: { spaceId, canSeeVisitors: false, inhabitants: [] } };
    const anchor = { observerId: `scene:${personaId}`, spaceId, ceiling: "full" } as const;
    const visible = (subject?: WorldState["entities"][number]) => {
      if (!policy) return true;
      const result = senseSubject(
        state,
        policy,
        anchor,
        subject,
        `presence:${subject?.objectId ?? "visitor"}:${state.revision}`,
        "sight",
      );
      return hasFullDetail(result, anchor.observerId);
    };
    const canSeeVisitors = visible();
    if (!request.presence)
      return { frames: [], room: { spaceId, canSeeVisitors, inhabitants: [] } };
    const possessions = visitors
      ? await scenePossessions(client, authorization, scope, through)
      : [];
    const room = lookAsVisitor(map, spaceId, state, possessions, { personaId, senses });
    if (!room.ok) return { frames: [] };
    const actors = new Map(
      state.entities
        .filter(
          (entry) =>
            entry.conversationMode ||
            policy?.actors.includes(entry.objectId) ||
            (entry.needs !== undefined &&
              (state.lifecycle === undefined || entry.lifecycle?.status !== "dead")),
        )
        .map((entry) => [entry.objectId, entry]),
    );
    const inhabitants = room.entities.flatMap(({ id, name }) => {
      const subject = actors.get(id);
      if (!subject || !visible(subject)) return [];
      return [{ kind: "inhabitant" as const, id, name }];
    });
    return { frames: [], room: { spaceId, canSeeVisitors, inhabitants } };
  }
  if (request.describe) {
    const possessions = visitors ? await scenePossessions(client, authorization, scope, head) : [];
    const behavior = state.surfaces
      ? installedWorldBehaviorPack(
          installed,
          resources.map(({ value }) => value),
        ).policy
      : undefined;
    const room = describeRoom(state, await anchorAt(head), visitors, possessions, behavior, {
      personaId,
      senses: await sensesAt(head),
    });
    return { frames: room ? [room] : [] };
  }
  const key = JSON.stringify([
    principalId,
    worldMembershipId,
    personaId,
    tenantId,
    scope.worldId,
    scope.timelineId,
    scope.spaceId,
    scope.partitionId,
    scope.interest.selection,
    scope.interest.conversation,
    scope.interest.operator,
    installed.contentHash,
  ]);
  const position = (n: bigint) => `${n}.${sha256Hex(new TextEncoder().encode(`${key}:${n}`))}`;
  const cursor = position(head);
  const frames: (ScenePerception | ScenePerceptionGap)[] = [];
  const finish = (spaceId: SpaceId) => ({ cursor, start: { cursor, spaceId, state }, frames });
  if (!request.cursor || request.cursor === cursor) return finish(await anchorAt(head));
  const floor = head > windowSize ? head - windowSize : 0n;
  const parts = /^(\d{1,19})\.[0-9a-f]{64}$/u.exec(request.cursor);
  const previous = parts ? BigInt(parts[1]!) : -1n;
  if (previous < 0n || previous > head || position(previous) !== request.cursor) {
    frames.push(gap);
    return finish(await anchorAt(head));
  }
  const appendHearing = (
    hearing: SoundHearing,
    sequence: bigint,
    simulationTime: ScenePerception["simulationTime"],
  ) => {
    frames.push({
      protocolVersion: 1,
      type: "perception",
      cursor: position(sequence),
      resolverVersion: "visitor-hearing@1",
      reasonCode: "direct-target",
      modality: "sound",
      simulationTime,
      spaceId: hearing.spaceId,
      detailLevel: "full",
      description: caption(hearing.text),
    });
  };
  const personalChanges = async (from: bigint, to: bigint) => {
    if (!visitors?.standingSounds?.length) return;
    for (const change of await sceneVisitorHearings(client, authorization, visitorScope, from, to))
      appendHearing(change.hearing, change.partitionSequence, change.simulationTime);
  };
  let after = previous;
  if (after < floor) {
    frames.push(gap);
    // A single act may write more listener rows than the public replay window.
    await personalChanges(after, floor);
    after = floor;
  }
  let spaceId =
    after === previous && request.start?.cursor === request.cursor
      ? request.start.spaceId
      : await anchorAt(after);
  let senses = await sensesAt(after);
  const observerId = `scene:${personaId}`;
  for await (const entry of sceneHistory(
    client,
    authorization,
    scope,
    stored.packContentHash,
    after,
    head,
    after === previous ? request : { ...request, cursor: position(after) },
  )) {
    if (!entry) {
      if (!frames.length) frames.push(gap);
      await personalChanges(after, head);
      return finish(await anchorAt(head));
    }
    const { event, kernelEvent, state: at } = entry;
    const own =
      event.principalId === principalId &&
      event.attribution.personaId === personaId &&
      event.attribution.worldMembershipId === worldMembershipId;
    if (event.type === VISITOR_SENSE) {
      for (const fact of decodeVisitorSense(event).facts)
        if (fact.kind === "light-changed" || (own && fact.personaId === personaId))
          senses = replayVisitorSense(senses, fact);
      continue;
    }
    if (event.type === VISITOR_HEARING) {
      const hearing = decodeVisitorHearing(event);
      if (
        hearing.personaId === personaId &&
        hearing.principalId === principalId &&
        hearing.worldMembershipId === worldMembershipId
      )
        appendHearing(hearing, event.partitionSequence, event.simulationTime);
      continue;
    }
    const dark = visitors && visitorDark(visitors, spaceId, at, senses);
    const anchor = { observerId, spaceId, ceiling: "full" } as const;
    if (event.type === "VisitorSpeech") {
      const speech = decodeVisitorSpeech(event);
      const { kind, spaceId: room, text } = speech;
      const speakerPersonaId = event.attribution.personaId;
      if (
        !speakerPersonaId ||
        room !== spaceId ||
        (kind === "whisper" &&
          (speech.recipientPersonaId !== personaId ||
            speech.recipientPrincipalId !== principalId ||
            speech.recipientWorldMembershipId !== worldMembershipId))
      )
        continue;
      const modality = kind === "emote" ? "sight" : "sound";
      if (dark && modality === "sight") continue;
      if (kind !== "whisper" && policy) {
        const result = senseSubject(at, policy, anchor, undefined, event.eventId, modality);
        if (!hasFullDetail(result, observerId)) continue;
      }
      frames.push({
        protocolVersion: 1,
        type: "perception",
        cursor: position(event.partitionSequence),
        resolverVersion: "visitor-speech@1",
        reasonCode: kind === "whisper" ? "direct-target" : "space-contents",
        modality,
        simulationTime: event.simulationTime,
        spaceId,
        detailLevel: "full",
        description: speechDescriptions[kind],
        speech: { kind, speakerPersonaId, text },
      });
      continue;
    }
    if (!kernelEvent && event.type !== VISITOR_USE) {
      if (own) spaceId = decodeVisitorTransition(event).spaceId;
      continue;
    }
    if (!policy) continue;
    const source = kernelEvent
      ? { eventId: event.eventId, commandId: event.commandId, kernelEvent }
      : undefined;
    const visitor = visitors ? { personaId, senses, policy: visitors } : undefined;
    let sensed = source && resolveAnchoredPerception(at, source, policy, anchor, visitor);
    const effects: string[] = [];
    for (const cue of request.cues) {
      if (cue.sourceEventId !== event.eventId || Date.parse(cue.expiresAt) <= now()) continue;
      if (
        !source &&
        (cue.kind !== "sound" ||
          cue.reference !== VISITOR_USE ||
          cue.objectId !== (event.payload as VisitorUsePayload).targetId)
      )
        continue;
      const modality = ["sound", "footstep", "splash"].includes(cue.kind) ? "sound" : "sight";
      if (dark && modality === "sight") continue;
      const heard = senseCue(at, source, policy, anchor, cue, modality, visitor);
      if (!heard || heard.modality !== modality) continue;
      sensed ??= heard;
      if (heard.detailLevel === "full") effects.push(captions[cue.kind]);
    }
    if (!sensed) continue;
    const { reasonCode, modality, simulationTime, resolverVersion } = sensed;
    const inclusion = CANDIDATE_SOURCES.find((code) => code === reasonCode);
    if (!inclusion) continue;
    const common = {
      protocolVersion: 1,
      type: "perception",
      cursor: position(event.partitionSequence),
      modality,
      simulationTime,
      spaceId,
      resolverVersion,
      reasonCode: inclusion,
    } as const;
    const reduced = dark || sensed.detailLevel === "reduced";
    let description =
      !kernelEvent && !reduced
        ? captions.sound
        : describePerception(visitors, {
            ...sensed,
            detailLevel: reduced ? "reduced" : "full",
            type: kernelEvent?.type ?? VISITOR_USE,
          });
    if (reduced) {
      frames.push({ ...common, detailLevel: "reduced", description });
      continue;
    }
    if (kernelEvent && effects.length) {
      const suffix = ` ${effects.join(" ")}`;
      description = caption(description, suffix);
    }
    frames.push({
      ...common,
      detailLevel: "full",
      description,
      ...(sensed.actorId === undefined ? {} : { actorId: sensed.actorId }),
      ...(sensed.targetId === undefined ? {} : { targetId: sensed.targetId }),
    });
  }
  return finish(spaceId);
}
