import type { CognitiveEventDraft } from "@clockgrove/contracts";
import { decodeEpisodeRecorded } from "@clockgrove/contracts";
import type { HistoricWorldEvent } from "@clockgrove/domain";
import {
  type BeliefHistoryRevision,
  type BeliefPolicy,
  beliefIdOf,
  cognitionHash,
  episodeEvidence,
  foldWorldCognition,
  foldWorldPerceptions,
  type PerceivedCognition,
  type PerceptionSourceEvent,
  perceiveWorldCognition,
  type RecordedPerception,
  reviseWorldBeliefs,
  type WorldPerceptionPolicy,
} from "@clockgrove/kernel";

import { decodeCanonicalNode } from "./canonical-node.js";
import { WORLD_KERNEL_EVENT_TYPES } from "./event-registry.js";
import type { PartitionReplayPorts } from "./partition-replay.js";
import { replayToSequence } from "./partition-replay.js";
import { plainValue } from "./partition-state.js";
import type { RuntimeAuthorizationContext } from "./persistence.js";
import type { PartitionSnapshotPorts } from "./snapshots.js";
import type { WorldPartitionScope } from "./world-command.js";

export {
  type BeliefPolicy,
  beliefPolicyOf,
  cognitionHash,
  foldWorldPerceptions,
  PERCEPTION_POLICY_TYPE,
  type PerceivedCognition,
  type PerceptionSourceEvent,
  perceiveWorldCognition,
  perceptionPolicyOf,
  type RecordedPerception,
  type WorldPerceptionPolicy,
  worldPerceptions,
} from "@clockgrove/kernel";

/** The recovery page: one replay page of events per pass (`REPLAY_PAGE` of partition replay). */
const RECOVERY_PAGE = 2_000n;
const KERNEL_EVENT_TYPES: ReadonlySet<string> = new Set(WORLD_KERNEL_EVENT_TYPES);

/**
 * What a committed command computed for its world: the declaration, the belief policy its actors
 * learn under (absent: no revisions), and, unless the fold threw, the drafts, each episode with the
 * holder it is evidence about.
 */
export interface WorldCommandPerceptions {
  readonly policy: WorldPerceptionPolicy;
  readonly beliefs?: BeliefPolicy;
  readonly perceptions?: readonly PerceivedCognition[];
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
  /**
   * The latest stored revision of each named belief on the scope's timeline. The batch's episodes are
   * written in its own transaction, so no stored revision cites one: a pass that wrote one also moved
   * the cursor past the batch, whose record then answers "moved".
   */
  beliefHistory(
    authorization: RuntimeAuthorizationContext,
    scope: WorldPartitionScope,
    beliefs: readonly { readonly actorId: string; readonly beliefId: string }[],
  ): Promise<readonly BeliefHistoryRevision[]>;
}

/**
 * The drafts a batch records: its perceptions and episodes, and, under a belief policy, the revisions
 * its episodes cause against the stored history of the beliefs they bear on (`reviseWorldBeliefs`).
 * The history is read before the cursor is locked; a pass that wrote revisions in between also
 * moved the cursor, so this batch's record answers "moved" and writes nothing.
 */
async function withRevisions(
  authorization: RuntimeAuthorizationContext,
  scope: WorldPartitionScope,
  perceived: readonly PerceivedCognition[],
  beliefs: BeliefPolicy | undefined,
  store: PerceptionStorePort,
): Promise<RecordedPerception[]> {
  if (beliefs === undefined) return perceived.map(({ commandId, draft }) => ({ commandId, draft }));
  const touched = new Map<string, { actorId: string; beliefId: string }>();
  for (const { draft, holder } of perceived) {
    if (draft.type !== "EpisodeRecorded") continue;
    const evidence = episodeEvidence(decodeEpisodeRecorded(draft.payload), draft.actorId, holder);
    if (evidence === undefined) continue;
    const beliefId = beliefIdOf(scope.worldId, draft.actorId, {
      subject: evidence.subject,
      relation: evidence.relation,
      object: draft.actorId,
    });
    touched.set(beliefId, { actorId: draft.actorId, beliefId });
  }
  const history =
    touched.size === 0
      ? []
      : await store.beliefHistory(authorization, scope, [...touched.values()]);
  return reviseWorldBeliefs(perceived, {
    policy: beliefs,
    scope: { worldId: scope.worldId, timelineId: scope.timelineId },
    history,
  }).perceptions;
}

/**
 * Rebuilds one actor's perceptions and episodes from the partition's journal alone: replays from the
 * partition's birth and folds every kernel event through `through` (a partition sequence, such as the
 * perception cursor) with `foldWorldPerceptions`, one replay page at a time, or, under a belief
 * policy, with `foldWorldCognition`, so the actor's belief revisions are rebuilt too. Answers the
 * actor's drafts in the order the passes record them, each once, and their `cognitionHash`.
 */
export async function rebuildActorCognition(
  authorization: RuntimeAuthorizationContext,
  scope: WorldPartitionScope,
  policy: WorldPerceptionPolicy,
  actorId: string,
  through: bigint,
  ports: PartitionReplayPorts & PartitionSnapshotPorts,
  beliefs?: BeliefPolicy,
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
  const history: BeliefHistoryRevision[] = [];
  for (let from = 1n; from <= through; from += RECOVERY_PAGE) {
    const to = from + RECOVERY_PAGE - 1n < through ? from + RECOVERY_PAGE - 1n : through;
    const page = await ports.events.readPartition(partition, { from, to });
    const sources = kernelSources(page);
    let folded: {
      readonly perceptions: readonly RecordedPerception[];
      readonly state: typeof state;
    };
    if (beliefs === undefined) folded = foldWorldPerceptions(state, sources, policy);
    else {
      const cognition = foldWorldCognition(state, sources, policy, {
        policy: beliefs,
        scope: { worldId: scope.worldId, timelineId: scope.timelineId },
        history,
      });
      history.push(...cognition.revisions);
      folded = cognition;
    }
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
 * the gap (`RECOVERY_PAGE` events) is replayed from the cursor and folded through `perceiveWorldCognition`.
 * Rebuilding the state at the cursor replays from the partition's latest snapshot, as every replay of
 * a partition does. A concurrent writer that moved the cursor is not retried: the cursor it left is
 * returned. `trailing` is true when the cursor still stands before the live batch's end (or, with no
 * live batch, before the head), so the caller schedules one more pass; `progressed` is false when the
 * pass moved nothing, so a caller that would only spin stops. `recorded` counts the perceptions this
 * pass wrote: a pass that moved the cursor over events nobody perceived records none. Under a belief
 * policy (`beliefs`) the batch's belief revisions are recorded with its perceptions and episodes, in
 * the same write and under the same cursor: there is no second cursor.
 */
export async function recordWorldPerceptions(
  authorization: RuntimeAuthorizationContext,
  scope: WorldPartitionScope,
  policy: WorldPerceptionPolicy,
  live:
    | {
        readonly from: bigint;
        readonly to: bigint;
        readonly perceptions?: readonly PerceivedCognition[];
      }
    | undefined,
  ports: RecordWorldPerceptionsPorts,
  beliefs?: BeliefPolicy,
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
      const drafts = await withRevisions(authorization, scope, live.perceptions, beliefs, store);
      if ((await store.record(authorization, scope, live.from, live.to, drafts)) === "moved")
        return settled(false);
      return {
        recordedThrough: live.to,
        recovered: 0,
        recorded: drafts.length,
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
  const perceptions = await withRevisions(
    authorization,
    scope,
    perceiveWorldCognition(start.state, kernelSources(page), policy).perceptions,
    beliefs,
    store,
  );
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
