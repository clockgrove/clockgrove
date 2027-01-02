import {
  AuthorizationRefusedError,
  isSnapshotCompatible,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  JournalReadIntegrityError,
  JournalRouteNotFoundError,
  loadPartitionSnapshot,
  NO_PRIVACY_CEILING,
  type ProjectionReplayPorts,
  ReplayIntegrityError,
  type ReplayStart,
  type RuntimeAuthorizationDenial,
  replayBirth,
  replayReached,
  replayToSequence,
  shownWithout,
  snapshotCompatibility,
  WORLD_GENESIS_CREATED,
  type WorldAuthorizationPort,
} from "@clockgrove/application";
import { ContractDecodeError, decodeBrowserScope, type PrincipalId } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  type InspectorAccess,
  JOURNAL_WINDOW,
  type JournalAttempt,
  type PostgreSqlBranchTimelines,
  type PostgreSqlClient,
  PostgreSqlInspectorAudit,
  PostgreSqlJournalRangeSource,
  PostgreSqlKeptWorldStore,
  PostgreSqlObjectHistoryReader,
  PostgreSqlRuntimeStateReader,
  PostgreSqlSnapshotStore,
  withdrawnThings,
} from "@clockgrove/persistence";
import { replayHistory } from "./history-replay.js";
import { assertIdLengths, INSPECT_GRANT } from "./inspector.js";
import { openingCauses } from "./opening-causes.js";
import type { RuntimeScope } from "./types.js";
import { assertWorldCommandContext, worldAuthorization } from "./world-commands.js";
import {
  attemptRows,
  decodeMerged,
  type JournalCursor,
  journalPlaces,
  journalRow,
  type MergedRead,
  mergedPage,
} from "./world-journal.js";

/** The journal inspection's route (`docs/protocols/living-yard-observation.md`). */
export const JOURNAL_ROUTES = ["/v1/runtime/journal"] as const;

/**
 * Strict `{ schemaVersion: 1, tenantId, worldId, timelineId, spaceId }` plus, optionally,
 * `beforeSequence` (a page cursor) and `replayTo` (a partition sequence to replay to), each a
 * positive decimal string. With `allPlaces: true`, use `limit` and `cursor` instead.
 */
export interface JournalInput {
  readonly scope: RuntimeScope;
  readonly merged?: MergedRead;
  readonly beforeSequence?: bigint;
  readonly replayTo?: bigint;
}

/** One journal event and its recorded cause, as the envelope holds them; no payload. */
export interface JournalEventRow {
  readonly placeId: string;
  readonly spaceId: string;
  readonly partitionId: string;
  readonly eventId: string;
  readonly type: string;
  readonly partitionSequence: string;
  readonly journalPosition: string;
  readonly simulationTime: string;
  readonly recordedAt: string;
  readonly privacyClass: string;
  readonly commandId: string;
  readonly causationId: string | null;
  readonly effectiveActorId: string;
  readonly causalRootActionId: string;
  /** Entry ID for the rule-firing inspector in this journal's scope. */
  readonly ruleFiringId: string | null;
  readonly decisionTraceId: string | null;
  /** A player whose stay ended for good here, and who removed them when another did. */
  readonly departure?: {
    readonly personaId: string;
    readonly forGood: true;
    readonly by?: string;
  };
  /** An undo put it out of play (`docs/protocols/undo.md`). */
  readonly takenBack?: true;
}

/** The world as replay rebuilt it at `to`, from its birth or a snapshot; public scene fields only. */
export type JournalReplay =
  | {
      readonly status: "replayed";
      readonly to: string;
      readonly start: string;
      readonly eventsApplied: number;
      readonly stateHash: string;
      readonly revision: string;
      readonly simulationTime: string;
      readonly rainIntensity: number;
      /** Present when `to` is the projection's covered head: whether replay reproduced it. */
      readonly matchesLive?: boolean;
      readonly entities: readonly {
        readonly objectId: string;
        readonly locationId: string | null;
        readonly selectedAction: string | null;
      }[];
    }
  | { readonly status: "unavailable"; readonly to: string; readonly reason: string };

export interface JournalPage {
  readonly schemaVersion: 1;
  readonly journalHead: string;
  readonly opening?: readonly import("@clockgrove/contracts").OpeningCause[];
  /** Merged pages follow engine order. Local pages are newest first. */
  readonly cursor?: JournalCursor | null;
  readonly events: readonly JournalEventRow[];
  /**
   * What players tried in their own words while this window was written, in the page's order, at most
   * as many as its events. A refused attempt has no event. `moreAttempts` says the oldest are left out.
   */
  readonly attempts?: readonly JournalAttempt[];
  readonly moreAttempts?: true;
  /** The cursor of the next older window, or null at the start of the journal. */
  readonly beforeSequence: string | null;
  readonly replay?: JournalReplay;
}

/**
 * Decision: one replay folds at most 2,000 events past its start, the snapshot sweep's interval
 * (`SNAPSHOT_INTERVAL_EVENTS`, cloudflare-entry.ts) and one replay page (`REPLAY_PAGE`,
 * partition-replay.ts). Where the sweep runs, every position is within it of a snapshot; where it
 * does not (the local hosts run no Cron Trigger), a position further from birth is unavailable
 * instead of a fold of the whole journal in one request.
 */
const REPLAY_LIMIT_EVENTS = 2_000n;

const KEYS = ["schemaVersion", "tenantId", "worldId", "timelineId", "spaceId"];
const OPTIONAL = ["beforeSequence", "replayTo", "allPlaces", "limit", "cursor"];

function sequence(value: unknown, path: string): bigint {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,18}$/u.test(value))
    throw new ContractDecodeError(path, "positive decimal string required");
  return BigInt(value);
}

export function decodeJournalInput(value: unknown): JournalInput {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new ContractDecodeError("request", "object required");
  const input = value as Record<string, unknown>;
  if (
    input.schemaVersion !== 1 ||
    !KEYS.every((key) => key in input) ||
    !Object.keys(input).every((key) => KEYS.includes(key) || OPTIONAL.includes(key))
  )
    throw new ContractDecodeError("request", "invalid envelope");
  const scope = decodeBrowserScope({
    tenantId: input.tenantId,
    worldId: input.worldId,
    timelineId: input.timelineId,
    spaceId: input.spaceId,
  });
  assertIdLengths(Object.values(scope));
  return {
    scope,
    ...decodeMerged(input),
    ...(input.beforeSequence === undefined
      ? {}
      : { beforeSequence: sequence(input.beforeSequence, "request.beforeSequence") }),
    ...(input.replayTo === undefined
      ? {}
      : { replayTo: sequence(input.replayTo, "request.replayTo") }),
  };
}

/**
 * The world debugger’s journal in engine order across places or newest first locally. Includes every
 * event type the caller's ceiling may read, each with the cause its envelope records; and, on
 * request, a replay to one journal position. The causal chain's `runtime:world-inspect` grant and
 * `operator_evidence` ceiling, rate limit and audit, with subject `journal`. Reads under the
 * caller's own authority, so a row above its ceiling is absent and a replay across one is
 * unavailable; it writes nothing but the audit row.
 */
export class PostgreSqlJournalInspector {
  private readonly audit: PostgreSqlInspectorAudit;
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly replayPorts: ProjectionReplayPorts,
    private readonly state = new PostgreSqlRuntimeStateReader(client),
    private readonly branches?: Pick<
      PostgreSqlBranchTimelines,
      "readHistoryCut" | "readHistoryStart"
    >,
    private readonly memberships?: WorldAuthorizationPort,
  ) {
    this.audit = new PostgreSqlInspectorAudit(client);
  }

  async inspect(input: JournalInput, context: TrustedExecutionContext): Promise<JournalPage> {
    const page = await this.readPage(input, context);
    if (input.scope.timelineId.startsWith("branch:"))
      await new PostgreSqlKeptWorldStore(this.client).markCopyRead(
        worldAuthorization(context),
        input.scope,
      );
    return page;
  }

  private async readPage(
    input: JournalInput,
    context: TrustedExecutionContext,
  ): Promise<JournalPage> {
    try {
      assertWorldCommandContext(context, input.scope, INSPECT_GRANT);
      if (!context.privacyCeiling.allowedCategories.includes("operator_evidence"))
        throw new AuthorizationRefusedError("inspection ceiling refused");
    } catch (error) {
      await this.deny(input, context.principalId, undefined, context.correlationId);
      throw error;
    }
    const authorization = worldAuthorization(context);
    await this.audit.admit(authorization);
    let decision: InspectorAccess["decision"] = "allow";
    let reasonCode: InspectorAccess["reasonCode"] = "failed";
    try {
      const cut = await this.branches?.readHistoryCut(authorization, input.scope);
      const history = new PostgreSqlObjectHistoryReader(this.client, cut);
      const placement = cut
        ? await history.forkPlacement(authorization, {
            ...input.scope,
            partitionId: cut.partitionId,
          })
        : (await this.state.read(authorization, input.scope)).placement;
      const places = await journalPlaces(this.client, authorization, input.scope, cut);
      if (input.merged) {
        const page = await mergedPage(
          this.memberships,
          history,
          authorization,
          input.scope,
          places,
          input.merged,
        );
        reasonCode = "served";
        return page;
      }
      const partition = {
        tenantId: input.scope.tenantId,
        worldId: input.scope.worldId,
        timelineId: input.scope.timelineId,
        partitionId: placement.partitionId,
      };
      const head = placement.journalHead;
      const before =
        input.beforeSequence === undefined || input.beforeSequence > head + 1n
          ? head + 1n
          : input.beforeSequence;
      const window = await history.read(authorization, partition, before);
      const attempts = await history.attempts(
        authorization,
        { ...partition, spaceId: input.scope.spaceId },
        {
          from: window.beforeSequence ?? undefined,
          before: before > head ? undefined : before,
          limit: JOURNAL_WINDOW,
        },
      );
      const replay =
        input.replayTo === undefined
          ? undefined
          : await this.replay(
              authorization,
              partition,
              input.scope,
              input.replayTo,
              placement,
              cut,
            );
      const birth = window.events.some((e) => e.type === WORLD_GENESIS_CREATED)
        ? await openingCauses(this.client, authorization, input.scope)
        : undefined;
      reasonCode = "served";
      return {
        schemaVersion: 1,
        journalHead: head.toString(),
        ...(birth && { opening: birth.opening }),
        events: window.events.map((event) =>
          journalRow(
            event,
            input.scope.spaceId,
            places,
            window.takenBack.has(event),
            window.positions.get(event)!,
          ),
        ),
        ...attemptRows(attempts, JOURNAL_WINDOW),
        beforeSequence: window.beforeSequence?.toString() ?? null,
        ...(replay === undefined ? {} : { replay }),
      };
    } catch (error) {
      if (error instanceof AuthorizationRefusedError) {
        decision = "deny";
        reasonCode = "authority-mismatch";
      }
      if (error instanceof JournalRouteNotFoundError) reasonCode = "not-found";
      throw error;
    } finally {
      await this.audit.record(authorization, access(input, decision, reasonCode));
    }
  }

  /** Records a refused access under the requested tenant, whether or not the principal is a member. */
  deny(
    input: JournalInput,
    principalId: PrincipalId,
    denial: RuntimeAuthorizationDenial | undefined,
    correlationId?: import("@clockgrove/contracts").CorrelationId,
  ): Promise<void> {
    return this.audit.record(
      {
        tenantId: input.scope.tenantId,
        principalId,
        ...(correlationId === undefined ? {} : { correlationId }),
        privacyCeiling: NO_PRIVACY_CEILING,
      },
      access(input, "deny", denial?.reasonCode ?? "authority-mismatch"),
    );
  }

  private async replay(
    authorization: ReturnType<typeof worldAuthorization>,
    partition: Parameters<typeof replayToSequence>[1],
    scope: RuntimeScope,
    to: bigint,
    placement: { readonly coveredHeadSequence: bigint },
    cut?: Awaited<ReturnType<PostgreSqlBranchTimelines["readHistoryCut"]>>,
  ): Promise<JournalReplay> {
    const unavailable = (reason: string): JournalReplay => ({
      status: "unavailable",
      to: to.toString(),
      reason,
    });
    if (to > placement.coveredHeadSequence)
      return unavailable("past the projection's covered head");
    const spaceId = scope.spaceId;
    const snapshots = this.replayPorts.snapshots;
    const committed = await snapshots.readCommitted(authorization, partition);
    const prefix = cut && to < cut.coveredPartitionSequence;
    const fork =
      cut && !prefix ? await this.branches?.readHistoryStart(authorization, scope) : undefined;
    if (cut && !prefix && !fork) return unavailable("fork history unavailable");
    const pack = cut?.packContentHash ?? committed?.packContentHash;
    if (!pack) return unavailable("no committed state readable");
    const auth = prefix
      ? {
          ...authorization,
          privacyCeiling: {
            version: 1 as const,
            allowedCategories: authorization.privacyCeiling.allowedCategories.filter(
              (v) => v === "public_scene",
            ),
          },
        }
      : authorization;
    const startScope = prefix ? { ...partition, timelineId: cut.parentTimelineId } : partition;
    const compatibility = snapshotCompatibility(pack);
    const ref = (await snapshots.list(auth, startScope, to)).findLast((ref) =>
      isSnapshotCompatible(ref.compatibility, compatibility),
    );
    const base =
      !prefix && fork && (!ref || ref.coveredPartitionSequence <= fork.coveredPartitionSequence)
        ? fork
        : undefined;
    const covered = base?.coveredPartitionSequence ?? ref?.coveredPartitionSequence ?? 0n;
    if (to - covered > REPLAY_LIMIT_EVENTS)
      return unavailable(
        `${to - covered} events past ${covered === 0n ? "the world's birth" : `the snapshot at #${covered}`}; a replay folds at most ${REPLAY_LIMIT_EVENTS} events and no snapshot is nearer`,
      );
    try {
      const ports = {
        ...this.replayPorts,
        events: new JournalRangeReader(
          new PostgreSqlJournalRangeSource(this.client, auth),
          JOURNAL_EVENT_REGISTRY,
        ),
      };
      let start: ReplayStart;
      if (base) start = base;
      else if (ref)
        start = {
          state: (await loadPartitionSnapshot(auth, ref, pack, ports)).document.state,
          coveredPartitionSequence: ref.coveredPartitionSequence,
          snapshotId: ref.snapshotId,
        };
      else start = await replayBirth(auth, startScope, ports);
      const { view: replayed } = await replayHistory(partition, start, to, ports, cut);
      const { state } = replayed;
      return {
        status: "replayed",
        to: to.toString(),
        start: replayed.start,
        eventsApplied: replayed.eventsApplied,
        stateHash: replayed.stateHash,
        revision: state.revision.toString(),
        simulationTime: state.simulationTime.toString(),
        rainIntensity: state.weather.rainIntensity,
        ...(committed && to === committed.coveredPartitionSequence
          ? { matchesLive: replayReached(replayed, committed.stored.stateHash) }
          : {}),
        // The hash is the fold's; the entities shown leave out what a visitor deleted since.
        entities: shownWithout(state, await withdrawnThings(this.client, auth, partition))
          .entities.filter((entity) => entity.spaceId === spaceId)
          .map((entity) => ({
            objectId: entity.objectId,
            locationId: entity.locationId ?? null,
            selectedAction:
              entity.selectedAction === undefined
                ? null
                : `${entity.selectedAction.kind} → ${entity.selectedAction.targetObjectId ?? "None"}`,
          })),
      };
    } catch (error) {
      // A row above the caller's ceiling is a gap to its reader, so only a gap may be the ceiling;
      // every other reason is a damaged journal or an unregistered event, and says so.
      if (error instanceof JournalReadIntegrityError)
        return unavailable(
          error.reason === "sequence-gap"
            ? "journal sequence-gap: an event above your privacy ceiling, or a missing one"
            : `journal integrity failure (${error.reason})`,
        );
      if (error instanceof ReplayIntegrityError) return unavailable(`replay ${error.reason}`);
      throw error;
    }
  }
}

/** The snapshot store a journal replay starts from; the rest comes from the caller. */
export function journalReplayPorts(
  client: PostgreSqlClient,
  ports: Omit<ProjectionReplayPorts, "snapshots">,
): ProjectionReplayPorts {
  return { ...ports, snapshots: new PostgreSqlSnapshotStore(client) };
}

function access(
  input: JournalInput,
  decision: InspectorAccess["decision"],
  reasonCode: InspectorAccess["reasonCode"],
): InspectorAccess {
  const { worldId, timelineId, spaceId } = input.scope;
  return { subject: "journal", worldId, timelineId, spaceId, decision, reasonCode };
}
