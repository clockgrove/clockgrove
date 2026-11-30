import {
  COGNITIVE_PRIVACY_CLASS,
  type CognitiveEventDraft,
  decodeOpaqueId,
  PERCEPTION_RECORDED_SCHEMA_VERSION,
  type PerceivedEvent,
  type PerceptionRecordedPayload,
} from "@clockgrove/contracts";
import {
  type HistoricWorldEvent,
  replayWorldEvents,
  type WorldState,
  worldEventRole,
} from "@clockgrove/domain";
import {
  type AudienceReason,
  canonicalBytes,
  PERCEIVABLE_EVENT_TYPES,
  resolveAudience,
  sha256Hex,
} from "@clockgrove/kernel";

import { decodeCanonicalNode } from "./canonical-node.js";
import { WORLD_KERNEL_EVENT_TYPES } from "./event-registry.js";
import { computePayloadHash } from "./journal-verification.js";
import type { PartitionReplayPorts } from "./partition-replay.js";
import { replayToSequence } from "./partition-replay.js";
import { plainValue } from "./partition-state.js";
import type { RuntimeAuthorizationContext } from "./persistence.js";
import type { PartitionSnapshotPorts } from "./snapshots.js";
import type { WorldPartitionScope } from "./world-command.js";
import { formEpisode } from "./world-episodes.js";

/** The pack policy resource that declares a world's cognitive actors and their perception policy. */
export const PERCEPTION_POLICY_TYPE = "clockgrove.perception-policy";

/** The recovery page: one replay page of events per pass (`REPLAY_PAGE` of partition replay). */
const RECOVERY_PAGE = 2_000n;
const PERCEIVABLE: ReadonlySet<string> = new Set(PERCEIVABLE_EVENT_TYPES);
const KERNEL_EVENT_TYPES: ReadonlySet<string> = new Set(WORLD_KERNEL_EVENT_TYPES);

/** A world's installed perception declaration. */
export interface WorldPerceptionPolicy {
  /** `<resource id>@<version>` of the installed policy resource. */
  readonly policyVersion: string;
  readonly actors: readonly string[];
  readonly modality: string;
  readonly modalities: Readonly<Record<string, string>>;
  /** The kernel audience resolver's policy (version 3). */
  readonly policy: Readonly<Record<string, unknown>>;
}

/**
 * The perception declaration among a world's installed policies, or undefined when it has none. The
 * world-pack SDK validated it at install; a malformed one here throws rather than perceives.
 */
export function perceptionPolicyOf(
  installed: readonly { readonly id: string; readonly version: number; readonly value: unknown }[],
): WorldPerceptionPolicy | undefined {
  const found = installed.filter(
    (entry) =>
      typeof entry.value === "object" &&
      entry.value !== null &&
      (entry.value as { type?: unknown }).type === PERCEPTION_POLICY_TYPE,
  );
  if (found.length === 0) return undefined;
  const [only] = found;
  const value = only?.value as
    | {
        schemaVersion?: unknown;
        actors?: unknown;
        modality?: unknown;
        modalities?: unknown;
        policy?: unknown;
      }
    | undefined;
  const modalities = value?.modalities;
  const policy = value?.policy;
  if (
    only === undefined ||
    found.length > 1 ||
    value?.schemaVersion !== 1 ||
    !Array.isArray(value.actors) ||
    !value.actors.every((actor) => typeof actor === "string") ||
    typeof value.modality !== "string" ||
    typeof modalities !== "object" ||
    modalities === null ||
    Array.isArray(modalities) ||
    !Object.values(modalities).every((modality) => typeof modality === "string") ||
    typeof policy !== "object" ||
    policy === null ||
    Array.isArray(policy)
  )
    throw new Error("installed perception policy malformed");
  return {
    policyVersion: `${only.id}@${only.version}`,
    actors: value.actors as string[],
    modality: value.modality,
    modalities: modalities as Record<string, string>,
    policy: policy as Record<string, unknown>,
  };
}

/** One committed kernel event, under its journal event ID and the command that wrote it. */
export interface PerceptionSourceEvent {
  readonly eventId: string;
  readonly commandId: string;
  readonly kernelEvent: HistoricWorldEvent;
}

/**
 * A cognitive draft the perception pass records, a perception or the episode it formed, and the
 * command that wrote the perceived event.
 */
export interface RecordedPerception {
  readonly commandId: string;
  readonly draft: CognitiveEventDraft;
}

/** What a committed command computed for its world: the declaration and, unless it threw, the drafts. */
export interface WorldCommandPerceptions {
  readonly policy: WorldPerceptionPolicy;
  readonly perceptions?: readonly RecordedPerception[];
}

/** Where recorded perceptions and the per-partition cursor are kept. */
export interface PerceptionStorePort {
  cursor(
    authorization: RuntimeAuthorizationContext,
    scope: WorldPartitionScope,
  ): Promise<bigint | undefined>;
  /** Records the perceptions of events `(from, to]` when the cursor is `from`; `moved` otherwise. */
  record(
    authorization: RuntimeAuthorizationContext,
    scope: WorldPartitionScope,
    from: bigint,
    to: bigint,
    perceptions: readonly RecordedPerception[],
  ): Promise<"recorded" | "moved">;
}

/**
 * The perceptions of `events`, folded in order into `stateBefore`. Each perceivable event is resolved
 * against the state after it; a declared actor the resolver includes, or excludes as `inattentive`,
 * gets one perception, followed by the episode it forms when it is salient (`formEpisode`). Pure; a
 * refused or unaddressable event yields none.
 */
export function worldPerceptions(
  stateBefore: WorldState,
  events: readonly PerceptionSourceEvent[],
  policy: WorldPerceptionPolicy,
): RecordedPerception[] {
  return foldWorldPerceptions(stateBefore, events, policy).perceptions;
}

/** `worldPerceptions` and the state after the last event. */
export function foldWorldPerceptions(
  stateBefore: WorldState,
  events: readonly PerceptionSourceEvent[],
  policy: WorldPerceptionPolicy,
): { readonly perceptions: RecordedPerception[]; readonly state: WorldState } {
  const declared = new Set(policy.actors);
  const perceptions: RecordedPerception[] = [];
  let state = stateBefore;
  for (const source of events) {
    state = replayWorldEvents(state, [source.kernelEvent]);
    const event = source.kernelEvent;
    if (!PERCEIVABLE.has(event.type)) continue;
    const entities = state.entities;
    const role = (name: "actor" | "target"): string | null => {
      const id = worldEventRole(event, name);
      return id !== null && entities.some((entity) => entity.objectId === id) ? id : null;
    };
    const actorId = role("actor");
    const targetId = role("target");
    const spaceOf = (id: string | null): string | null => {
      const entity =
        id === null ? undefined : entities.find((candidate) => candidate.objectId === id);
      return typeof entity?.spaceId === "string" ? entity.spaceId : null;
    };
    const spaceId = spaceOf(actorId) ?? spaceOf(targetId);
    if (spaceId === null || (actorId === null && targetId === null)) continue;
    const payload = event.payload as { readonly regionId?: unknown };
    const regionIds = typeof payload.regionId === "string" ? [payload.regionId] : [];
    const modality = policy.modalities[event.type] ?? policy.modality;
    const outcome = resolveAudience(
      {
        version: 1,
        type: event.type,
        eventId: source.eventId,
        modality,
        sourceRevision: state.revision,
        spaceId,
        actorId,
        targetId,
        regionIds,
      },
      state,
      policy.policy,
    );
    if (!outcome.ok) continue;
    const { resolverVersion } = outcome.value;
    const reasons = [...outcome.value.reasons]
      .filter(
        (reason) =>
          declared.has(reason.observerId) &&
          (reason.outcome === "included" || reason.code === "inattentive"),
      )
      .sort((left, right) => compareText(left.observerId, right.observerId));
    const formed: RecordedPerception[] = [];
    for (const reason of reasons) {
      const draft = perceptionDraft({
        source,
        reason,
        modality,
        resolverVersion,
        revision: state.revision,
        policyVersion: policy.policyVersion,
        perceived: { spaceId, regionIds, actorId, targetId },
      });
      perceptions.push({ commandId: source.commandId, draft });
      const episode = formEpisode(draft);
      if (episode !== undefined) formed.push({ commandId: source.commandId, draft: episode });
    }
    perceptions.push(...formed);
  }
  return { perceptions, state };
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function perceptionDraft(input: {
  readonly source: PerceptionSourceEvent;
  readonly reason: AudienceReason;
  readonly modality: string;
  readonly resolverVersion: string;
  readonly revision: bigint;
  readonly policyVersion: string;
  readonly perceived: {
    readonly spaceId: string;
    readonly regionIds: readonly string[];
    readonly actorId: string | null;
    readonly targetId: string | null;
  };
}): CognitiveEventDraft {
  const { source, reason, perceived } = input;
  const observerId = reason.observerId;
  const revision = Number(input.revision);
  const perceptionId = `perception:${sha256Hex(canonicalBytes([source.eventId, observerId]))}`;
  const seen: PerceivedEvent | undefined =
    reason.detailLevel === "none"
      ? undefined
      : {
          simulationTime: Number(source.kernelEvent.simulationTime),
          spaceId: perceived.spaceId,
          regionIds: perceived.regionIds,
          ...(reason.detailLevel === "full" && perceived.actorId !== null
            ? { actorId: perceived.actorId }
            : {}),
          ...(reason.detailLevel === "full" && perceived.targetId !== null
            ? { targetId: perceived.targetId }
            : {}),
        };
  const payload: PerceptionRecordedPayload = {
    perceptionId,
    provenance: {
      ownerActorId: observerId,
      sources: [{ kind: "event", id: source.eventId, revision }],
      acquisition: "direct-perception",
      epistemic: "direct",
      policyVersion: input.policyVersion,
      modelVersion: "none",
    },
    sourceEventId: source.eventId,
    sourceEventType: source.kernelEvent.type,
    sourceRevision: revision,
    reasonCode: reason.code,
    detailLevel: reason.detailLevel,
    modality: input.modality as PerceptionRecordedPayload["modality"],
    resolverVersion: input.resolverVersion,
    ...(seen === undefined ? {} : { perceived: seen }),
  };
  return {
    schemaVersion: PERCEPTION_RECORDED_SCHEMA_VERSION,
    eventId: decodeOpaqueId(perceptionId, "EventId"),
    type: "PerceptionRecorded",
    actorId: observerId,
    simulationTime: source.kernelEvent.simulationTime as bigint,
    privacyClass: COGNITIVE_PRIVACY_CLASS,
    payloadHash: computePayloadHash(payload),
    payload: payload as unknown as Readonly<Record<string, unknown>>,
  };
}

/** The hash of an actor's cognitive stream: SHA-256 of the canonical `[eventId, payloadHash]` list. */
export function cognitionHash(
  events: readonly { readonly eventId: string; readonly payloadHash: string }[],
): string {
  return `sha256:${sha256Hex(canonicalBytes(events.map((event) => [event.eventId, event.payloadHash])))}`;
}

/**
 * Rebuilds one actor's perceptions and episodes from the partition's journal alone: replays from the
 * partition's birth and folds every kernel event through `through` (a partition sequence, such as the
 * perception cursor) with `foldWorldPerceptions`, one replay page at a time. Answers the actor's
 * drafts in the order the passes record them, each once, and their `cognitionHash`.
 */
export async function rebuildActorCognition(
  authorization: RuntimeAuthorizationContext,
  scope: WorldPartitionScope,
  policy: WorldPerceptionPolicy,
  actorId: string,
  through: bigint,
  ports: PartitionReplayPorts & PartitionSnapshotPorts,
): Promise<{ readonly drafts: readonly CognitiveEventDraft[]; readonly cognitionHash: string }> {
  const committed = await ports.snapshots.readCommitted(authorization, scope);
  if (committed === undefined) throw new Error("partition has no committed state");
  const partition = {
    tenantId: scope.tenantId,
    timelineId: scope.timelineId,
    partitionId: scope.partitionId,
  };
  let { state } = await replayToSequence(
    authorization,
    scope,
    0n,
    committed.packContentHash,
    ports,
  );
  const drafts: CognitiveEventDraft[] = [];
  const seen = new Set<string>();
  for (let from = 1n; from <= through; from += RECOVERY_PAGE) {
    const to = from + RECOVERY_PAGE - 1n < through ? from + RECOVERY_PAGE - 1n : through;
    const page = await ports.events.readPartition(partition, { from, to });
    const folded = foldWorldPerceptions(state, kernelSources(page), policy);
    state = folded.state;
    for (const { draft } of folded.perceptions) {
      if (draft.actorId !== actorId || seen.has(draft.eventId)) continue;
      seen.add(draft.eventId);
      drafts.push(draft);
    }
  }
  return { drafts, cognitionHash: cognitionHash(drafts) };
}

function kernelSources(
  page: readonly {
    readonly eventId: string;
    readonly commandId: string;
    readonly type: string;
    readonly payload: unknown;
  }[],
): PerceptionSourceEvent[] {
  return page
    .filter((event) => KERNEL_EVENT_TYPES.has(event.type))
    .map((event) => ({
      eventId: event.eventId,
      commandId: event.commandId,
      kernelEvent: plainValue(
        decodeCanonicalNode((event.payload as { kernelEvent: never }).kernelEvent),
      ) as HistoricWorldEvent,
    }));
}

export type RecordWorldPerceptionsPorts = {
  readonly store: PerceptionStorePort;
} & PartitionReplayPorts &
  PartitionSnapshotPorts;

/**
 * Records the perceptions of a committed command, or catches the partition's perceptions up, in one
 * write. A live batch is recorded only when the cursor stands where it starts; otherwise one page of
 * the gap (`RECOVERY_PAGE` events) is replayed from the cursor and folded through `worldPerceptions`.
 * Rebuilding the state at the cursor replays from the partition's latest snapshot, as every replay of
 * a partition does. A concurrent writer that moved the cursor is not retried: the cursor it left is
 * returned. `trailing` is true when the cursor still stands before the live batch's end (or, with no
 * live batch, before the head), so the caller schedules one more pass; `progressed` is false when the
 * pass moved nothing, so a caller that would only spin stops. `recorded` counts the perceptions this
 * pass wrote: a pass that moved the cursor over events nobody perceived records none.
 */
export async function recordWorldPerceptions(
  authorization: RuntimeAuthorizationContext,
  scope: WorldPartitionScope,
  policy: WorldPerceptionPolicy,
  live:
    | {
        readonly from: bigint;
        readonly to: bigint;
        readonly perceptions?: readonly RecordedPerception[];
      }
    | undefined,
  ports: RecordWorldPerceptionsPorts,
): Promise<{
  readonly recordedThrough: bigint;
  readonly recovered: number;
  readonly recorded: number;
  readonly trailing: boolean;
  readonly progressed: boolean;
}> {
  const { store } = ports;
  const partition = {
    tenantId: scope.tenantId,
    timelineId: scope.timelineId,
    partitionId: scope.partitionId,
  };
  const cursor = (await store.cursor(authorization, scope)) ?? 0n;
  const settled = async (progressed: boolean, recovered = 0) => {
    const through = (await store.cursor(authorization, scope)) ?? 0n;
    return {
      recordedThrough: through,
      recovered,
      recorded: 0,
      progressed: progressed || through > cursor,
      trailing: through < (live?.to ?? through),
    };
  };
  if (live !== undefined) {
    if (live.perceptions !== undefined && cursor === live.from) {
      if (
        (await store.record(authorization, scope, live.from, live.to, live.perceptions)) === "moved"
      )
        return settled(false);
      return {
        recordedThrough: live.to,
        recovered: 0,
        recorded: live.perceptions.length,
        trailing: false,
        progressed: true,
      };
    }
    if (cursor >= live.to)
      return {
        recordedThrough: cursor,
        recovered: 0,
        recorded: 0,
        trailing: false,
        progressed: false,
      };
  }
  const committed = await ports.snapshots.readCommitted(authorization, scope);
  if (committed === undefined)
    return {
      recordedThrough: cursor,
      recovered: 0,
      recorded: 0,
      trailing: false,
      progressed: false,
    };
  const head = committed.coveredPartitionSequence;
  const target = head < cursor + RECOVERY_PAGE ? head : cursor + RECOVERY_PAGE;
  if (target <= cursor)
    return {
      recordedThrough: cursor,
      recovered: 0,
      recorded: 0,
      trailing: false,
      progressed: false,
    };
  const start = await replayToSequence(
    authorization,
    scope,
    cursor,
    committed.packContentHash,
    ports,
  );
  const page = await ports.events.readPartition(partition, { from: cursor + 1n, to: target });
  const perceptions = worldPerceptions(start.state, kernelSources(page), policy);
  if ((await store.record(authorization, scope, cursor, target, perceptions)) === "moved")
    return settled(false);
  return {
    recordedThrough: target,
    recovered: perceptions.length,
    recorded: perceptions.length,
    trailing: target < (live?.to ?? head),
    progressed: true,
  };
}
