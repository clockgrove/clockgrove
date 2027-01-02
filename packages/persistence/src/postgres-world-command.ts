import type {
  EncodedDecisionCognitionReads,
  EncodedPartitionCognition,
  EncodedPartitionState,
  EncodedScheduleItem,
  EncodedStateRow,
  EncodedWorldContinuation,
  InstalledVisitorPolicy,
  JournalExecuteRequest,
  JournalExecuteResult,
  JournalPostCommitNotifier,
  KeyEncryptionKeys,
  LearnedReadFailure,
  LockedPartitionState,
  RuntimeAuthorizationContext,
  RuntimeMetrics,
  StoredLearnedCognition,
  TimelineClockPolicy,
  UnshownCommit,
  WorldCommandAppend,
  WorldCommandJournal,
  WorldCommandStep,
  WorldLearningRead,
  WorldPartitionScope,
} from "@clockgrove/application";
import {
  AuthorizationRefusedError,
  BranchRefusedError,
  CanonicalNodeError,
  CharactersPrepared,
  commandFamily,
  computePayloadHash,
  consolidationCadenceOf,
  createTimelineClockPolicy,
  decodeCanonicalNode,
  decodeGenesisClockPolicy,
  decodePartitionState,
  decodeStateRows,
  decodeTimelineClockPolicy,
  decodeWorldContinuation,
  encodeCanonicalNode,
  fatalScene,
  type GameTable,
  GameTableForgottenError,
  isClockCommand,
  isPlaced,
  isRuleControlCommand,
  isVisitorCommand,
  JournalRevisionConflictError,
  JournalRouteNotFoundError,
  JournalTimeoutError,
  LEARNED_READ_LIMIT,
  LivePartition,
  MEDIA_WITHDRAWAL,
  NO_METRICS,
  namedByCommand,
  PartitionStateIntegrityError,
  RefereePrepared,
  RuleFiringTakenBackError,
  readsPossessions,
  recordMetric,
  roundPlayers,
  standingIn,
  stateRowChanges,
  UtilityPrepared,
  undoActionOf,
  VISITOR_ANSWER,
  VISITOR_JOIN,
  VISITOR_MOVE,
  type VisitorBody,
  visitorKey,
  visitorsJudged,
  visitorsOf,
  WaitingActTakenBackError,
} from "@clockgrove/application";
import {
  CommandIdempotencyInvariantError,
  ContractDecodeError,
  decodeBeliefRevised,
  decodeEpisodeRecorded,
  decodeOpaqueId,
  decodePerceptionRecorded,
  decodeRelationshipRevised,
  isAuthoringCommandType,
  type SpaceId,
} from "@clockgrove/contracts";
import { nextStepAt, passesOrder } from "./place-deadline.js";
import { playerMentions } from "./postgres-actor-documents.js";
import type { PendingAsk } from "./postgres-ask.js";
import { PostgreSqlChangesetApplications } from "./postgres-changeset-applications.js";
import { COGNITIVE_OVERLAY_CTE } from "./postgres-cognitive-overlay.js";
import type { JournalFailureStage } from "./postgres-journal.js";
import { decodeResult, encodeRequest, mapDatabaseError } from "./postgres-journal.js";
import {
  asWorldOwner,
  insertDecisionCognitionReads,
  readPartitionCognition,
  readPlaceCognition,
} from "./postgres-partition-cognition.js";
import {
  arrivedHands,
  PlayerElsewhereError,
  readArrivalAdmitted,
  readMembershipsAt,
  readPartyMemberships,
  readPlayersElsewhere,
  readRecallElsewhere,
  readSharedWorld,
} from "./postgres-place-elsewhere.js";
import {
  type PlaceCaller,
  PlaceVisitors,
  unshownCommit,
  writesVisitorEvidence,
} from "./postgres-place-visitors.js";
import { PostgreSqlPlayerJournalKeys } from "./postgres-player-journal-keys.js";
import { assertPreviewRunActive } from "./postgres-preview-runs.js";
import { encodeSchedules, readContinuation, readPendingSchedules } from "./postgres-schedules.js";
import { queryInParts } from "./postgres-statement-parts.js";
import {
  afterWorldCommandCommit,
  authorizedRead,
  installAuthorization,
  type PostgreSqlClient,
  withClientTransaction,
} from "./postgres-transaction.js";
import {
  beforeUndo,
  holdLine,
  restoredPlaces,
  restoreElsewhere,
  takeBack,
} from "./postgres-undo.js";
import {
  admitVisitor,
  holdMediaWriting,
  lockedGoneThing,
  parentCut,
  placeBrought,
  readGameTable,
  readMarks,
  visitorRoles,
  withVisitorEvidence,
} from "./postgres-visitors.js";
import { worldNameTaken, writeWorldGraphInTransaction } from "./postgres-world-graph.js";
import { WorldModeRefusedError, worldModeRefusesActions } from "./postgres-world-modes.js";

/** Every fault point of a world command: the SQL stages, plus the gap after the kernel call. */
export type WorldCommandFailureStage = JournalFailureStage | "after-kernel";

/** Fault points `begin_command` knows; the others apply to `append_command` only. */
const BEGIN_STAGES: readonly WorldCommandFailureStage[] = [
  "after-receipt",
  "after-head-locks",
  "before-commit",
];

export interface PostgreSqlWorldCommandTestHooks {
  /** Test-only fault point. Every listed point is before COMMIT. */
  readonly failureStage?: WorldCommandFailureStage;
  /** Simulates transport loss after COMMIT; its error is deliberately observable. */
  readonly afterCommit?: () => Promise<void>;
}

/**
 * Bounds of one world-command transaction, set with `SET LOCAL` semantics so they end with it:
 * - `lockTimeoutMs` (`lock_timeout`): how long one lock wait (a receipt, head or state row held by
 *   another command) may last before the command fails with a retryable `JournalTimeoutError('lock')`;
 * - `statementTimeoutMs` (`statement_timeout`): how long one statement (`begin_command`, the reads,
 *   `append_command`) may run before it fails with `JournalTimeoutError('statement')`;
 * - `idleInTransactionTimeoutMs` (`idle_in_transaction_session_timeout`): how long the transaction may
 *   sit idle while the kernel runs between begin and append. Past it PostgreSQL ends the session
 *   (FATAL 25P03), the append fails with `JournalTimeoutError('idle')` and nothing commits, so one
 *   kernel call can never hold the partition locks longer. The client often sees only the closed
 *   socket, so a connection failure after a step that outlasted the bound maps to the same error.
 */
export interface PostgreSqlWorldCommandTimeouts {
  readonly lockTimeoutMs: number;
  readonly statementTimeoutMs: number;
  readonly idleInTransactionTimeoutMs: number;
}

/**
 * Defaults: a contended partition fails fast and retries (3 s) rather than queueing behind a long
 * chain; one statement may take 10 s; one kernel call may hold the locks 30 s. The kernel admits
 * calls of up to 4096 events (`DUE_WORK_ADVANCE_BUDGET` uses that maximum), about 1.2 ms per event
 * on an idle host, so the largest admitted call already needs about 5 s and more on a shared CPU.
 * 30 s matches the Workers default CPU limit of one invocation, which bounds a kernel call anyway.
 */
export const WORLD_COMMAND_TIMEOUTS: PostgreSqlWorldCommandTimeouts = Object.freeze({
  lockTimeoutMs: 3_000,
  statementTimeoutMs: 10_000,
  idleInTransactionTimeoutMs: 30_000,
});

export class WorldCommandFaultInjectedError extends Error {
  constructor(readonly stage: WorldCommandFailureStage) {
    super(`world command fault injected at ${stage}`);
    this.name = "WorldCommandFaultInjectedError";
  }
}

type Row = Readonly<Record<string, unknown>>;

export function record(value: unknown, what: string): Row {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`PostgreSQL returned a malformed ${what}`);
  }
  return value as Row;
}

export function text(source: Row, key: string): string {
  const value = source[key];
  if (typeof value !== "string") throw new TypeError(`PostgreSQL returned a malformed ${key}`);
  return value;
}

/** Whether the pack installed in world `$2` of tenant `$1` declares games or holdings (`declaresGames`). */
export const DECLARES_GAMES_SQL = `EXISTS (
  SELECT FROM clockgrove_birth.pack_installations AS installed
    JOIN clockgrove_birth.pack_artifact_resources AS resource USING (tenant_id, pack_id, pack_version)
   WHERE installed.tenant_id = $1 AND installed.world_id = $2 AND resource.resource_kind = 'policies'
     AND convert_from(resource.content, 'UTF8')::jsonb->>'type' = 'clockgrove.visitor-policy'
     AND convert_from(resource.content, 'UTF8')::jsonb?| ARRAY['games','holdings'])`;

/** Where a visitor stands before an undo they ask for or agree to; `undefined` for one who is not here. */
async function standsNow(
  client: PostgreSqlClient,
  key: Parameters<typeof readPendingSchedules>[1],
  aggregate: unknown,
  caller: PlaceCaller,
  before: Awaited<ReturnType<typeof beforeUndo>> | undefined,
) {
  const { state } = decodeLockedPartitionState(
    aggregate,
    before?.schedules ?? (await readPendingSchedules(client, key)),
    before ? before.continuation : await readContinuation(client, key),
  ).document;
  const body = visitorsOf(state).body(caller);
  const anchor = body?.steppedOut?.returnTo ?? standingIn(body);
  // The dead stand nowhere, and may take back what killed them.
  return anchor === null && !body?.needs?.diedBy
    ? undefined
    : { anchor, ...(state.stances && { closures: state.stances.closed }) };
}

/**
 * Decodes the locked aggregate `begin_command` returned, with its schedule rows and continuation, and
 * verifies them.
 */
export function decodeLockedPartitionState(
  value: unknown,
  schedules: readonly EncodedScheduleItem[],
  continuation: EncodedWorldContinuation | undefined,
  cognition?: EncodedPartitionCognition,
): LockedPartitionState {
  try {
    return decodeStoredPartitionState(value, schedules, continuation, cognition);
  } catch (error) {
    // A stored row that does not decode is durable corruption, never a client or server-code error.
    if (
      error instanceof TypeError ||
      error instanceof SyntaxError ||
      error instanceof RangeError ||
      error instanceof CanonicalNodeError
    )
      throw new PartitionStateIntegrityError("malformed-document");
    throw error;
  }
}

function decodeStoredPartitionState(
  value: unknown,
  schedules: readonly EncodedScheduleItem[],
  continuation: EncodedWorldContinuation | undefined,
  cognition: EncodedPartitionCognition | undefined,
): LockedPartitionState {
  const aggregate = record(value, "partition state");
  const documentVersion = aggregate.documentVersion;
  const document = aggregate.document;
  if (typeof documentVersion !== "number" || !Array.isArray(document)) {
    throw new TypeError("PostgreSQL returned a malformed partition state");
  }
  const stored: EncodedPartitionState = {
    revision: BigInt(text(aggregate, "revision")),
    simulationTime: BigInt(text(aggregate, "simulationTime")),
    documentVersion,
    document,
    documentHash: text(aggregate, "documentHash"),
    stateHash: text(aggregate, "stateHash"),
    rows: decodeStateRows(aggregate.rows),
    schedules,
  };
  const { packContentHash, packId, packVersion, declaresGames } = aggregate;
  return {
    revision: stored.revision,
    coveredHeadSequence: BigInt(text(aggregate, "coveredHeadSequence")),
    packContentHash: typeof packContentHash === "string" ? packContentHash : undefined,
    ...(typeof packId === "string" && typeof packVersion === "string"
      ? { packId, packVersion }
      : {}),
    ...(typeof declaresGames === "boolean" ? { declaresGames } : {}),
    document: decodePartitionState(stored, cognition),
    schedules,
    ...(continuation === undefined
      ? {}
      : {
          continuation: {
            commandId: continuation.commandId,
            record: decodeWorldContinuation(continuation),
          },
        }),
  };
}

/**
 * Encodes `append` for `append_command`; `held` gives the world's rows as stored before the act, read
 * only when the act does not name the rows it changed.
 */
function encodeAppend(
  request: JournalExecuteRequest,
  append: WorldCommandAppend,
  held: () => readonly EncodedStateRow[],
): string {
  const state = append.state;
  const changed =
    state === undefined ? undefined : (append.rowChanges ?? stateRowChanges(held(), state.rows));
  return encodeSchedules({
    commandId: request.command.commandId,
    outcome: append.outcome,
    visitorDenial: append.visitorDenial,
    privateResponses: append.privateResponses,
    mobility: append.mobility,
    referee: append.referee,
    events: append.events,
    dispatches: append.dispatches ?? [],
    stableResult: append.stableResult,
    projectionDelta: append.projectionDelta,
    ...(state === undefined
      ? {}
      : {
          state: {
            revision: state.revision,
            simulationTime: state.simulationTime,
            document: state.document,
            documentHash: state.documentHash,
            stateHash: state.stateHash,
            // Only the rows the act changed are sent and written, so a commit follows the act's size.
            rows: {
              put: changed?.put.map(({ table, key, value }) => [table, key, value]),
              removed: changed?.removed.map(({ table, key }) => [table, key]),
            },
            continuation: append.continuation ?? null,
          },
          schedules: append.schedules ?? { done: [], put: [] },
        }),
  });
}

/** The primary append closed its journal command. The exclusive line lock still protects
 * every restored document. Each begin must pair with its append before the next begin. */
async function recordUndo(
  client: PostgreSqlClient,
  place: WorldPartitionScope,
  clock: TimelineClockPolicy,
  elsewhere: NonNullable<WorldCommandAppend["elsewhere"]>,
  restored: Awaited<ReturnType<typeof restoredPlaces>>,
  placeCognition: ReadonlyMap<string, EncodedPartitionCognition>,
) {
  const clocks = [{ id: place.partitionId, policy: encodeCanonicalNode(clock) }];
  const records = elsewhere.map(({ request, step }) => {
    const id = request.route?.partitionId;
    if (!id) throw new TypeError("missing undo route");
    const state = restored.get(id);
    if (!state) throw new JournalRouteNotFoundError(id);
    const locked = decodeLockedPartitionState(
      state.aggregate,
      state.schedules,
      state.continuation,
      placeCognition.get(id),
    );
    const append = step({ ...locked, clockPolicy: state.clock });
    if (!append.clockPolicy) throw new Error("missing undo clock");
    clocks.push({ id, policy: encodeCanonicalNode(append.clockPolicy) });
    return {
      bytes: Buffer.from(request.commandBytes).toString("hex"),
      opening: encodeRequest(request, { aggregate: true, visitor: false }),
      writing: encodeAppend(request, append, () =>
        decodeStateRows(record(state.aggregate, "partition state").rows),
      ),
    };
  });
  // Last writes of the transaction, all by the same world principal. A grouped transaction
  // reinstalls its caller when the command returns.
  await installAuthorization(client, elsewhere[0]!.request.authorization);
  const { rows } = await queryInParts(
    client,
    `SELECT CASE clockgrove.begin_command(decode(bytes, 'hex'), opening::jsonb)->>'status'
              WHEN 'begun' THEN clockgrove.append_command(writing::jsonb)
            END AS result
       FROM jsonb_to_recordset($1::jsonb) AS commands(bytes text, opening text, writing text)`,
    [JSON.stringify(records)],
  );
  const results = rows.map((row) => decodeResult(row));
  if (results.length !== records.length || results.some((result) => !result.events.length))
    throw new Error("a place recorded nothing of an undo");
  const updated = await queryInParts(
    client,
    `UPDATE clockgrove.partition_states state SET clock_policy = clocks.policy
       FROM jsonb_to_recordset($3::jsonb) AS clocks(id text, policy jsonb)
      WHERE state.tenant_id = $1 AND state.timeline_id = $2 AND state.partition_id = clocks.id
      RETURNING state.partition_id`,
    [place.tenantId, place.timelineId, JSON.stringify(clocks)],
  );
  if (updated.rows.length !== clocks.length || updated.rows.length !== restored.size)
    throw new Error("missing undo clock");
  return results;
}

/** Whom a leave takes out of the world for good. */
export interface PlayerRemoval {
  /** The name the room the request asks for knows them by. */
  readonly personaId: string;
  /** Who that must be, once another room has said. */
  readonly principalId?: string;
}

/**
 * PostgreSQL adapter for world commands: one bounded transaction holding `clockgrove.begin_command`,
 * the reads of the locked schedule rows and continuation, the caller's synchronous step and
 * `clockgrove.append_command`. Nothing but that step runs while the receipt, head and state locks are
 * held.
 */
export class PostgreSqlWorldCommandJournal implements WorldCommandJournal {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly notifier?: JournalPostCommitNotifier,
    private readonly testHooks: PostgreSqlWorldCommandTestHooks = {},
    private readonly timeouts: PostgreSqlWorldCommandTimeouts = WORLD_COMMAND_TIMEOUTS,
    private readonly fence?: Readonly<{ routingEpoch: bigint; authorityEpoch: bigint }>,
    private readonly clockPolicyVersion?: bigint,
    private readonly ownerGeneration?: bigint,
    private readonly metrics: RuntimeMetrics = NO_METRICS,
    private readonly removePlayer?: PlayerRemoval,
    private readonly ask?: PendingAsk,
    private readonly playerKeys?: KeyEncryptionKeys,
  ) {}

  async recordUtilityAnswer(request: JournalExecuteRequest, answer: unknown) {
    await withClientTransaction(this.client, { authorization: request.authorization }, async () => {
      const saved = await this.client.query(
        `UPDATE clockgrove.command_receipts SET utility_answer=$4::jsonb
          WHERE tenant_id=$1 AND command_id=$2 AND NOT command_sealed AND command_bytes=$3 AND status='pending'
            AND utility_dispatch->>'principalId'=clockgrove.runtime_principal_id()
            AND utility_answer IS NULL RETURNING command_id`,
        [
          request.authorization.tenantId,
          request.command.commandId,
          request.commandBytes,
          JSON.stringify(answer),
        ],
      );
      if (!saved.rows.length) throw new Error("Missing utility dispatch");
    });
  }

  async recordedUtilityDecisions(request: JournalExecuteRequest, commandId: string) {
    const { authorization } = request;
    const { rows } = await withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      () =>
        this.client.query(
          `SELECT result#>'{projectionDelta,utilityDecisions}' AS decisions
           FROM clockgrove.command_receipts
          WHERE tenant_id=$1 AND command_id=$2 AND status='committed'`,
          [authorization.tenantId, commandId],
        ),
    );
    return (rows[0] as { decisions: unknown } | undefined)?.decisions ?? undefined;
  }

  async recordRefereeAnswer(
    request: JournalExecuteRequest,
    answer:
      | NonNullable<LockedPartitionState["refereeDecision"]>["answer"]
      | NonNullable<LockedPartitionState["characterAnswers"]>,
  ) {
    const kind = "gameCharacters" in answer ? "character" : "referee";
    await withClientTransaction(this.client, { authorization: request.authorization }, async () => {
      const { authorization, command, commandBytes } = request;
      // Check the original envelope before locking the receipt for update. Keep
      // the membership lock through commit, just as begin_command does on retry.
      const keys =
        this.playerKeys && isVisitorCommand(command.type)
          ? new PostgreSqlPlayerJournalKeys(this.client, this.playerKeys)
          : undefined;
      const sealed = await keys?.prepareCommand(
        { ...authorization, worldId: command.target.worldId },
        command.commandId,
        commandBytes,
        false,
        "answer",
      );
      const saved = await this.client.query(
        `UPDATE clockgrove.command_receipts SET ${kind}_answer=$4::jsonb
          WHERE tenant_id=$1 AND command_id=$2 AND command_sealed=$5 AND command_bytes=$3 AND status='pending'
            AND ${kind}_dispatch->>'principalId'=clockgrove.runtime_principal_id()
            AND ${kind}_answer IS NULL RETURNING command_id`,
        [
          authorization.tenantId,
          command.commandId,
          sealed ? Buffer.from(sealed, "hex") : commandBytes,
          JSON.stringify(
            sealed && keys
              ? await keys.sealDispatch(
                  { ...authorization, worldId: command.target.worldId },
                  command.commandId,
                  kind,
                  answer,
                )
              : answer,
          ),
          sealed !== undefined,
        ],
      );
      if (!saved.rows.length) throw new Error(`Missing ${kind} dispatch`);
    });
  }

  async executeWorldCommand(
    request: JournalExecuteRequest,
    step: WorldCommandStep,
    learning?: WorldLearningRead,
    changesetId?: string,
    previewStep?: import("@clockgrove/application").PreviewRunFence,
    visitorPolicy?: InstalledVisitorPolicy["policy"],
  ): Promise<JournalExecuteResult> {
    const stage = this.testHooks.failureStage;
    const appendStage = stage === undefined || stage === "after-kernel" ? null : stage;
    const beginStage =
      appendStage !== null && BEGIN_STAGES.includes(appendStage) ? appendStage : null;
    // Set when the kernel step outlasted the idle-in-transaction bound: PostgreSQL has then ended the
    // session, and the client may see only the broken socket, not the server's FATAL 25P03.
    let idleExceeded = false;
    let result: JournalExecuteResult;
    let otherPlaces: JournalExecuteResult[] | undefined;
    let physicalBranch = false;
    // Workers clocks advance only across I/O; every interval here spans database round trips.
    const started = Date.now();
    let lockWaitMs: number | undefined;
    // What the step handed to `append_command`; unset when the command was already decided.
    let written: WorldCommandAppend | undefined;
    let unshown: UnshownCommit | undefined;
    let learnedFailure: LearnedReadFailure | undefined;
    /** Once the command commits: its last captured input is what the next is written against. */
    let captured: (() => void) | undefined;
    const family = commandFamily(request.command);
    try {
      const options = {
        settings: {
          lock_timeout: `${this.timeouts.lockTimeoutMs}ms`,
          statement_timeout: `${this.timeouts.statementTimeoutMs}ms`,
          idle_in_transaction_session_timeout: `${this.timeouts.idleInTransactionTimeoutMs}ms`,
        },
        authorization: {
          ...request.authorization,
          correlationId:
            request.authorization.correlationId ?? request.command.context.correlationId,
        },
      };
      const completed = await withClientTransaction(this.client, options, async () => {
        if (request.waitingTurn) {
          const { tenantId, principalId } = request.authorization;
          const { worldId, timelineId } = request.command.target;
          // A different owner may still have the act in memory. Read after the lock in a fresh snapshot.
          await holdLine(this.client, { tenantId, timelineId });
          const waiting = await this.client.query(
            `SELECT 1 FROM clockgrove.waiting_acts
              WHERE (tenant_id, command_id, world_id, timeline_id, principal_id, space_id) = ($1,$2,$3,$4,$5,$6)
                AND settled_at IS NULL`,
            [
              tenantId,
              request.command.commandId,
              worldId,
              timelineId,
              principalId,
              request.route?.spaceId,
            ],
          );
          if (!waiting.rows.length) throw new WaitingActTakenBackError();
        }
        // Take the keeper and membership locks before consulting any receipt. A failed
        // departure rolls back the leave, its receipt and the invitation change together.
        const removal = async (departing: string | null) => {
          if (request.command.type !== "visitor.leave" || !request.route)
            throw new AuthorizationRefusedError("leave required");
          const { worldId, timelineId } = request.command.target;
          // The first call locks memberships before begin_command can take the world's lock.
          if (departing === null)
            await holdLine(this.client, { tenantId: request.authorization.tenantId, timelineId });
          const result = await this.client.query(
            "SELECT clockgrove.remove_player($1,$2,$3,$4,$5,$6) AS player",
            [
              request.authorization.tenantId,
              worldId,
              timelineId,
              // Both are members of the room the request named.
              request.authorizedSpaceId ?? request.route.spaceId,
              this.removePlayer?.personaId,
              departing,
            ],
          );
          const player = (result.rows[0] as { player: string | null }).player;
          const { principalId } = this.removePlayer ?? {};
          if (!player || (principalId !== undefined && player !== principalId))
            throw new AuthorizationRefusedError("removal refused");
          return player;
        };
        const permanent = permanentDeparture(request.command);
        const giveUpReturn = async (departing: boolean) => {
          const { worldId, timelineId } = request.command.target;
          const tenantId = request.authorization.tenantId;
          if (!departing) await holdLine(this.client, { tenantId, timelineId });
          const { rows } = await this.client.query(
            "SELECT clockgrove.give_up_return($1,$2,$3,$4) AS allowed",
            [tenantId, worldId, timelineId, departing],
          );
          if (!(rows[0] as { allowed: boolean }).allowed)
            throw new AuthorizationRefusedError("permanent departure refused");
        };
        if (permanent) await giveUpReturn(false);
        const removing = this.removePlayer ? await removal(null) : undefined;
        if (previewStep) await assertPreviewRunActive(this.client, request, previewStep);
        const visitor = isVisitorCommand(request.command.type);
        const player = { ...request.authorization, worldId: request.command.target.worldId };
        const playerKeys =
          visitor && this.playerKeys
            ? new PostgreSqlPlayerJournalKeys(this.client, this.playerKeys)
            : undefined;
        const sealedCommand = await playerKeys?.prepareCommand(
          player,
          request.command.commandId,
          request.commandBytes,
          request.authorityDecision.outcome === "deny",
        );
        const dispatchKeys = sealedCommand ? playerKeys : undefined;
        // begin_command takes the receipt, head and state row locks; its round trip is the wait.
        const lockStarted = Date.now();
        const begun = await this.client.query(
          `SELECT clockgrove.begin_command($1::bytea, $2::jsonb, $3::text) AS begun`,
          [
            request.commandBytes,
            encodeRequest(request, {
              ask: this.ask,
              aggregate: true,
              visitor,
              sealedCommand,
            }),
            beginStage,
          ],
        );
        lockWaitMs = Date.now() - lockStarted;
        const opened = record(record(begun.rows[0], "begin row").begun, "begin result");
        // New branch commands now hold the partition and timeline locks, in journal order.
        if (changesetId !== undefined) {
          const { target, attribution, commandId, type } = request.command;
          const membershipId = attribution.worldMembershipId;
          const spaceId = request.route?.spaceId;
          if (
            !spaceId ||
            !membershipId ||
            !isAuthoringCommandType(type) ||
            !(await new PostgreSqlChangesetApplications(this.client).authorizeStep(
              {
                tenantId: target.tenantId,
                worldId: target.worldId,
                timelineId: target.timelineId,
                spaceId,
                membershipId,
              },
              changesetId,
              {
                commandId,
                type,
                version: 1,
                payloadHash: computePayloadHash(request.command.payload).slice("sha256:".length),
              },
            ))
          )
            throw new AuthorizationRefusedError("registered changeset operation required");
        }
        if (opened.status === "decided") {
          const decided = decodeResult(opened);
          if (this.notifier !== undefined && decided.events.length > 0) {
            const timeline = await this.client.query(
              `SELECT kind FROM clockgrove.timelines WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3`,
              [
                request.authorization.tenantId,
                request.command.target.worldId,
                request.command.target.timelineId,
              ],
            );
            // A retry can emit post-commit hints too. Actor hints require a confirmed live timeline.
            physicalBranch = (timeline.rows[0] as { kind: string } | undefined)?.kind !== "live";
          }
          return decided;
        }
        if (opened.status !== "begun") {
          throw new TypeError("PostgreSQL returned a malformed begin status");
        }
        const route = request.route;
        if (route === undefined) throw new TypeError("a world command always has a route");
        if (this.fence !== undefined) {
          // begin_command already owns this partition's row lock. Read its current placement,
          // rather than trusting the earlier owner hydration, before the physical step runs.
          const heads = await this.client.query(
            `SELECT routing_epoch::text AS routing_epoch FROM clockgrove.timeline_partitions
              WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3
                AND partition_id = $4 AND space_id = $5`,
            [
              request.authorization.tenantId,
              request.command.target.worldId,
              request.command.target.timelineId,
              route.partitionId,
              route.spaceId,
            ],
          );
          if (heads.rows.length !== 1) throw new JournalRouteNotFoundError(route.partitionId);
          const epoch = BigInt(text(record(heads.rows[0], "partition head"), "routing_epoch"));
          for (const supplied of [this.fence.routingEpoch, this.fence.authorityEpoch]) {
            if (supplied !== epoch)
              throw new JournalRevisionConflictError("routing-epoch", supplied, epoch);
          }
        }
        // Rule controls order their event with physical commands in every world partition.
        // A control reads no pack, so this says whether its step needs the pack's games.
        const { type } = request.command;
        const control =
          isClockCommand(type) || isRuleControlCommand(type) || type === MEDIA_WITHDRAWAL;
        const ready = await this.client.query(
          `SELECT timeline.kind${control ? `, ${DECLARES_GAMES_SQL} AS declares_games` : ""}${request.ruleFiringId ? ", clockgrove.firing_in_play($1, $3, $4) AS in_play" : ""} FROM clockgrove.worlds AS world
            JOIN clockgrove.timelines AS timeline USING (tenant_id, world_id)
            WHERE world.tenant_id = $1 AND world.world_id = $2 AND timeline.timeline_id = $3
              AND world.lifecycle_status = 'ready' AND timeline.state = 'active'
            ${request.command.type === "DisableRule" || request.command.type === "EnableRule" || request.command.type === "EcologyIntervention" ? "FOR NO KEY UPDATE OF world FOR SHARE OF timeline" : "FOR SHARE OF world, timeline"}`,
          [
            request.authorization.tenantId,
            request.command.target.worldId,
            request.command.target.timelineId,
            ...(request.ruleFiringId ? [request.ruleFiringId] : []),
          ],
        );
        if (ready.rows.length !== 1) throw new JournalRouteNotFoundError(route.partitionId);
        const {
          kind,
          declares_games: declaresGames,
          in_play: inPlay,
        } = record(ready.rows[0], "ready timeline");
        if (request.ruleFiringId && inPlay !== true)
          throw new RuleFiringTakenBackError(request.ruleFiringId);
        physicalBranch = kind === "branch";
        if (physicalBranch && request.command.type === "world.advance") {
          const { rows } = await this.client.query(
            "SELECT clockgrove.branch_changeset_readiness($1,$2,$3,$4,$5) AS status",
            [
              request.authorization.tenantId,
              request.command.target.worldId,
              request.command.target.timelineId,
              route.spaceId,
              request.command.attribution.worldMembershipId ?? null,
            ],
          );
          const status = record(rows[0], "branch changeset readiness").status;
          if (status === "apply_failed") throw new BranchRefusedError("branch_apply_failed");
          if (status === "applying") throw new BranchRefusedError("branch_apply_pending");
          if (status !== "ready")
            throw new AuthorizationRefusedError("current branch participation required");
        }
        // The state row is locked, and only a holder of that lock writes these rows.
        const key = {
          tenantId: request.authorization.tenantId,
          timelineId: request.command.target.timelineId,
          partitionId: route.partitionId,
        };
        const place = { ...key, worldId: request.command.target.worldId, spaceId: route.spaceId };
        let caller: PlaceCaller | undefined;
        let admitted: Pick<
          LockedPartitionState,
          "brought" | "bringing" | "marks" | "withdrawal" | "unsaid" | "canRestore"
        > = {};
        if (isVisitorCommand(request.command.type)) {
          const { worldMembershipId, personaId } = request.command.attribution;
          if (!worldMembershipId || !personaId)
            throw new AuthorizationRefusedError("You do not have permission to visit this world.");
          const { roles } = request.authorityDecision.inputs;
          const { principalId } = request.authorization;
          caller = { principalId, worldMembershipId, personaId, roles };
          admitted = await admitVisitor(
            this.client,
            { ...place, worldMembershipId, personaId },
            request.authorization,
            roles,
            request.command,
            request.authorizedSpaceId ?? route.spaceId,
          );
          if (restoring(request.command)) {
            // Read with the caller's identity, before the physical step assumes the world's.
            admitted = { ...admitted, canRestore: await mayRestore(this.client, place, roles) };
          }
          if (type === VISITOR_ANSWER) {
            // A lone retry has already checked receipts. Apply the same fences as commit_place_batch.
            const { rows } = await this.client.query(
              `SELECT clockgrove.talk_taken_back($1,$2) AS unsaid, mode, reason
                 FROM clockgrove.world_mode($1,$3,$4,$5)`,
              [
                key.tenantId,
                request.command.commandId,
                place.worldId,
                key.timelineId,
                place.spaceId,
              ],
            );
            const state = rows[0] as import("@clockgrove/contracts").WorldModeState & {
              unsaid: boolean;
            };
            if (worldModeRefusesActions(state)) throw new WorldModeRefusedError(state);
            if (state.unsaid) admitted = { ...admitted, unsaid: true };
          }
        } else if (request.command.type === MEDIA_WITHDRAWAL)
          admitted = await lockedGoneThing(this.client, place, request.command.payload);
        // An undo goes on from the world as it was, which every read below then finds in place.
        const undo = undoActionOf(request.command.type, request.command.payload);
        const before = request.everyPlace ? await beforeUndo(this.client, place) : undefined;
        const left = undo && {
          revision: BigInt(text(record(opened.aggregate, "partition state"), "revision")),
          clock: before?.clock ?? (await readTimelineClockPolicy(this.client, key)),
        };
        // Whoever asks or agrees does so from where they stand now, though the world it goes back to may
        // not have them in it yet. One who is not here takes nothing back, and is refused as in any act.
        const asker =
          undo && caller && (await standsNow(this.client, key, opened.aggregate, caller, before));

        const back =
          undo &&
          left &&
          asker &&
          (await takeBack(
            this.client,
            place,
            undo,
            {
              ...left,
              places: before?.places ?? [],
              ...asker,
              closures: [...(asker.closures ?? []), ...(before?.closed ?? [])],
            },
            request.authorizedSpaceId,
          ));
        const aggregate = back?.aggregate ?? opened.aggregate;
        const restored =
          before && back && "acts" in back.takenBack
            ? await restoredPlaces(this.client, place)
            : undefined;
        const here = restored?.get(key.partitionId);
        const schedules = here?.schedules ?? (await readPendingSchedules(this.client, key));
        const continuation = here ? here.continuation : await readContinuation(this.client, key);
        const clockPolicy = here?.clock ?? (await readTimelineClockPolicy(this.client, key));
        if (
          this.clockPolicyVersion !== undefined &&
          this.clockPolicyVersion !== (left?.clock ?? clockPolicy).version
        ) {
          throw new JournalRevisionConflictError(
            "clock-policy",
            this.clockPolicyVersion,
            (left?.clock ?? clockPolicy).version,
          );
        }
        if (this.ownerGeneration !== undefined) {
          const owners = await this.client.query(
            `SELECT clock_owner_generation::text AS generation FROM clockgrove.partition_states
              WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3`,
            [key.tenantId, key.timelineId, key.partitionId],
          );
          if (owners.rows.length !== 1) throw new JournalRouteNotFoundError(key.partitionId);
          const generation = BigInt(text(record(owners.rows[0], "owner generation"), "generation"));
          if (generation !== this.ownerGeneration) {
            throw new JournalRevisionConflictError(
              "owner-generation",
              this.ownerGeneration,
              generation,
            );
          }
        }
        // The kernel reads the partition's private cognition whatever the command's ceiling, and what
        // its routine decisions read of it is written apart from the receipt; both run under the world
        // owner's ceiling, which is restored before `append_command` writes the receipt and events.
        // The step is synchronous and does no I/O.
        const policyProposalAuthorized =
          !physicalBranch &&
          request.command.type === "actor.policy-propose" &&
          (await proposalRecorded(this.client, request, true));
        const owner = request.command.target;
        let placeCognition: Awaited<ReturnType<typeof readPlaceCognition>> | undefined;
        const append = await asWorldOwner(this.client, request.authorization, owner, async () => {
          if (restored)
            placeCognition = await readPlaceCognition(
              this.client,
              key,
              [...restored.keys()],
              physicalBranch,
            );
          const cognition = placeCognition
            ? placeCognition.get(key.partitionId)
            : await readPartitionCognition(this.client, key, physicalBranch);
          const locked = decodeLockedPartitionState(
            control ? { ...record(aggregate, "partition state"), declaresGames } : aggregate,
            schedules,
            continuation,
            cognition,
          );
          const writer = {
            commandId: request.command.commandId,
            principalId: request.authorization.principalId,
            authorityDecisionId: request.authorityDecision.authorityDecisionId,
          };
          const deals =
            learning?.deals &&
            (await readDeedEvidence(
              this.client,
              { ...key, worldId: request.command.target.worldId },
              learning.deals.actors,
              physicalBranch,
              learning.deals.personaId,
            ));
          if (deals === "malformed-row") throw new TypeError("invalid resident deal evidence");
          const discretion =
            learning?.discretion &&
            (await readDeedEvidence(
              this.client,
              { ...key, worldId: request.command.target.worldId },
              learning.discretion.actors,
              physicalBranch,
              learning.discretion.personaId,
            ));
          const guardEvidence =
            learning?.guards &&
            (await readGuardEvidence(
              this.client,
              { ...key, worldId: request.command.target.worldId },
              learning.guards,
              physicalBranch,
            ));
          const learners =
            learning === undefined
              ? []
              : dueLearners(locked, learning.actorIds, learning.decides, learning.through);
          let learned =
            learners.length === 0
              ? undefined
              : await readLearnedCognition(
                  this.client,
                  { ...key, worldId: request.command.target.worldId },
                  learners,
                  physicalBranch,
                );
          // A learned row that does not decode reads as no learned cognition: the command commits.
          if (
            discretion === "malformed-row" ||
            learned === "malformed-row" ||
            guardEvidence === "malformed-row"
          )
            learnedFailure = "malformed-row";
          const lead = learning?.lead;
          const witnessedLead =
            !physicalBranch && lead
              ? await readWitnessedLead(
                  this.client,
                  { ...key, worldId: request.command.target.worldId },
                  lead,
                )
              : undefined;
          // Rule definitions are journalled separately from the physical state. Resolve their
          // latest declaration under the same lock as the append, including inherited changes.
          let branchPriorRule: LockedPartitionState["branchPriorRule"];
          if (
            (changesetId || request.authorityDecision.inputs.promotion) &&
            [
              "world.rule.put",
              "world.rule.remove",
              "world.schedule.create",
              "world.schedule.update",
              "world.schedule.remove",
            ].includes(request.command.type)
          ) {
            const op = record(request.command.payload, "authored rule operation");
            const ruleId =
              op.action === "create" ? text(op, "id") : text(record(op.id, "rule reference"), "id");
            const latest = await this.client.query(
              `SELECT event FROM (
                 (SELECT 1 AS priority, payload->'kernelEvent' AS event FROM clockgrove.events
                  WHERE (tenant_id,world_id,timeline_id)=($1,$2,$3) AND event_type='rule.authored'
                    AND payload->>'ruleId'=$4 ORDER BY journal_position DESC LIMIT 1)
                 UNION ALL
                 (SELECT 0, e.payload->'kernelEvent' FROM clockgrove.public_graph_fork_cut($1,$2,$3) cut
                  JOIN clockgrove.events e ON (e.tenant_id,e.world_id,e.timeline_id,e.partition_id)=
                    ($1,$2,cut.parent_timeline_id,cut.partition_id) AND e.partition_sequence<=cut.head_sequence
                  WHERE $5::boolean AND e.event_type='rule.authored' AND e.payload->>'ruleId'=$4
                  ORDER BY e.journal_position DESC LIMIT 1)
               ) effective ORDER BY priority DESC LIMIT 1`,
              [
                key.tenantId,
                request.command.target.worldId,
                key.timelineId,
                ruleId,
                physicalBranch,
              ],
            );
            if (latest.rows.length) {
              const stored = record(
                decodeCanonicalNode(record(latest.rows[0], "authored rule edit").event),
                "rule event",
              );
              branchPriorRule = stored.payload as NonNullable<
                LockedPartitionState["branchPriorRule"]
              >;
            }
          }
          const named = locked.document.state.place && namedByCommand(request.command);
          const nameTaken =
            named !== undefined &&
            (named.engine ||
              (await worldNameTaken(
                this.client,
                { ...key, worldId: request.command.target.worldId },
                named.id,
              )));
          const passes = passesOrder(nextStepAt(locked.document.state.orders), request.command);
          const standing =
            locked.document.state.visitors?.filter(
              (body) => body.standing && "instruction" in body.standing,
            ) ?? [];
          if (
            !admitted.marks &&
            visitorPolicy?.games?.some(
              (game) => game.turns?.characters?.length && game.turns.acts.includes("write"),
            )
          ) {
            admitted = {
              ...admitted,
              marks: await readMarks(
                this.client,
                place,
                physicalBranch ? await parentCut(this.client, place) : undefined,
              ),
            };
          }
          const electorate =
            request.command.type === "world.advance" &&
            visitorPolicy?.commons?.voters?.some((v) => v.proposeAt !== undefined)
              ? (locked.document.state.visitors ?? [])
              : [];
          const asked = PlaceVisitors.asked(
            request,
            caller,
            visitorPolicy,
            passes || standing.length > 0 || (caller !== undefined && clockPolicy.time === "play"),
          );
          const holds = readsPossessions(request.command) || learning?.possessions || passes;
          let visiting: Partial<LockedPartitionState> = {};
          let companions: string[] = [];
          if (caller !== undefined || asked.everyone || holds || electorate.length) {
            const visitors = new PlaceVisitors(
              { visitors: visitorsOf(locked.document.state) },
              admitted.brought ?? (await placeBrought(this.client, place, physicalBranch)),
            );
            await visitors.readRights(this.client, place, asked);
            const { state } = locked.document;
            const led = [
              ...standing,
              ...roundPlayers(request.command, state),
              ...visitorsJudged(
                request.command,
                state.lifts,
                visitorsOf(state),
                state.gifts,
                state.holdsFor,
              ),
            ];
            for (const body of electorate) if (!led.includes(body)) led.push(body);
            if (state.place && request.command.type === VISITOR_MOVE)
              companions = led.filter((body) => body.spaceId).map((body) => body.principalId);
            // A choice preview judges replies as well as movement. Askers are not travel companions.
            // A game preview lets anyone here ask and answer in turn, each by their own roles.
            if (request.previewReplies === "everyone")
              led.push(...(state.visitors ?? []).filter((b) => b.spaceId && !led.includes(b)));
            else if (
              request.previewReplies &&
              caller &&
              state.holdsFor &&
              visitorPolicy?.mobility?.bindings.some((b) => b.scopeType === "role")
            ) {
              const bodies = visitorsOf(state);
              for (const { agreed, player, asker } of state.holdsFor) {
                if (agreed || !player || visitorKey(player) !== visitorKey(caller)) continue;
                const body = bodies.body(asker);
                if (body && !led.includes(body)) led.push(body);
              }
            }
            visiting = {
              ...(caller !== undefined
                ? visitors.visitorFacts({ ...asked, caller }, request.command.payload).locked
                : asked.everyone
                  ? visitors.physicalFacts().locked
                  : {}),
              ...(holds && {
                holdings: { possessions: visitors.possessions, presentPersonas: [] },
              }),
              ...(led.length > 0 && {
                visitorRoles: await visitorRoles(this.client, place, led),
              }),
            };
          }
          if (removing) {
            // The whole person is removed, by whichever name of theirs the room that was asked for knows.
            const theirs = visiting.players?.filter((p) => p.principalId === removing);
            const departing =
              theirs?.find((p) => p.personaId === this.removePlayer?.personaId) ?? theirs?.[0];
            // Their body and what it carries can be taken out only where they are, and whoever is in no
            // place only where players come in, so nobody joins meanwhile.
            const home = locked.document.state.place;
            let away = departing
              ? undefined
              : visitorsOf(locked.document.state)
                  .all()
                  .filter((p) => p.principalId === removing)
                  .reduce<VisitorBody | undefined>(
                    (a, b) => (a && a.turn > b.turn ? a : b),
                    undefined,
                  );
            if (home && !departing) {
              const { at, present, last } = await readPlayersElsewhere(
                this.client,
                place,
                removing,
              );
              if (at && last) {
                const entry = visitorPolicy?.entrySpaceId;
                throw new PlayerElsewhereError(
                  at,
                  last.principalId,
                  await readMembershipsAt(this.client, place, at, last, entry),
                );
              }
              if (present || !home.first) throw new AuthorizationRefusedError("removal refused");
              away ??= last;
            }
            // A voluntary leave ends presence only. An absent member still holds
            // a right to return, and what they owned, until this.
            visiting = {
              ...visiting,
              departing: departing ?? null,
              ...(away && { away }),
              visitorAnchor: departing?.steppedOut?.returnTo ?? departing?.spaceId ?? null,
            };
          }
          if (permanent && caller) {
            const { principalId, worldMembershipId, personaId } = caller;
            const theirs = visitorsOf(locked.document.state)
              .all()
              .filter((p) => p.principalId === principalId);
            const here = theirs.some((p) => isPlaced(p) || p.steppedOut);
            // The membership lock taken first holds off a return from another place meanwhile.
            const { present, last } =
              here || !locked.document.state.place
                ? { present: here, last: undefined }
                : await readPlayersElsewhere(this.client, place, principalId);
            if (!present && (theirs.length || last))
              visiting = {
                ...visiting,
                departing: null,
                away: { principalId, worldMembershipId, personaId },
              };
          }
          const taken = back?.takenBack;
          let returned: { memberRoom: SpaceId; anchor: SpaceId } | undefined;
          if (caller && taken && "acts" in taken && taken.places.length) {
            const { at, last } = await readPlayersElsewhere(this.client, place, caller.principalId);
            if (at && last) {
              const memberships = await readMembershipsAt(
                this.client,
                place,
                at,
                last,
                visitorPolicy?.entrySpaceId,
              );
              const memberRoom = memberships.find(
                (m) =>
                  m.worldMembershipId === last.worldMembershipId && m.personaId === last.personaId,
              )?.spaceId;
              const anchor = last.steppedOut?.returnTo ?? standingIn(last);
              if (memberRoom && anchor) returned = { memberRoom, anchor };
            }
          }
          const fields = request.command.payload;
          const travels =
            [VISITOR_JOIN, VISITOR_MOVE].includes(type) ||
            (type === "visitor.care" &&
              visitorPolicy?.playerNeeds?.setback &&
              fields &&
              typeof fields === "object" &&
              "confirmCommandId" in fields);
          const company =
            caller && travels && locked.document.state.place
              ? await readPartyMemberships(this.client, place, [caller.principalId, ...companions])
              : undefined;
          const elsewhere =
            caller && company
              ? {
                  ...(await readPlayersElsewhere(this.client, place, caller.principalId)),
                  company,
                  memberships: company.get(caller.principalId) ?? [],
                }
              : undefined;
          const { place: division, breaks } = locked.document.state;
          const recallElsewhere =
            division && request.recallElsewhere
              ? await readRecallElsewhere(this.client, place)
              : undefined;
          const remote =
            division && admitted.canRestore && breaks?.length
              ? await restoreElsewhere(
                  this.client,
                  place,
                  breaks.map(({ thing }) => thing.objectId),
                )
              : undefined;
          const admission =
            division && type === "place.arrive"
              ? await readArrivalAdmitted(this.client, place, request.command.payload)
              : undefined;
          const confirmed =
            division &&
            (await arrivedHands(this.client, place, locked.document.state.privateHoldings));
          const sharedWorld =
            division !== undefined &&
            !division.first &&
            !visitorsOf(locked.document.state).shared() &&
            (await readSharedWorld(this.client, place));
          const stepStarted = Date.now();
          let saved = opened.referee ? record(opened.referee, "referee decision") : undefined;
          let characterAnswer = opened.characterAnswer;
          if (dispatchKeys) {
            if (saved)
              saved = await dispatchKeys.openReferee(player, request.command.commandId, saved);
            if (characterAnswer != null)
              characterAnswer = await dispatchKeys.openDispatch(
                player,
                request.command.commandId,
                "character",
                characterAnswer,
              );
          }
          let warningActHash: string | undefined;
          let inheritedFatalScene: string | undefined;
          if (
            (request.command.type === "visitor.commons" ||
              request.command.type === "visitor.mobility" ||
              request.command.type === "visitor.ask" ||
              request.command.type === "visitor.brace" ||
              request.command.type === "visitor.bar" ||
              request.command.type === "visitor.use" ||
              request.command.type === "visitor.care" ||
              request.command.type === "visitor.tear" ||
              request.command.type === "visitor.try" ||
              request.command.type === "visitor.referee") &&
            fields &&
            typeof fields === "object" &&
            "confirmCommandId" in fields &&
            typeof fields.confirmCommandId === "string"
          ) {
            const warning = await this.client.query(
              `SELECT result#>>'{value,refusal,actHash}' AS hash,
                      referee_dispatch->'prepared' AS prepared, referee_answer AS answer,
                      CASE WHEN command_sealed THEN command_bytes END AS sealed, request_hash
                 FROM clockgrove.command_receipts
                WHERE tenant_id=$1 AND command_id=$2 AND status='rejected'
                  AND target_address->>'timelineId'=$3 AND target_address->>'worldId'=$4
                  AND attribution->>'principalId'=clockgrove.runtime_principal_id()
                  AND result#>>'{value,refusal,code}'='confirmation-required'`,
              [
                request.authorization.tenantId,
                fields.confirmCommandId,
                key.timelineId,
                place.worldId,
              ],
            );
            if (warning.rows.length) {
              const row = record(warning.rows[0], "visitor warning");
              if (row.sealed != null) {
                const id = decodeOpaqueId(fields.confirmCommandId, "CommandId");
                if (!playerKeys || !(row.sealed instanceof Uint8Array))
                  throw new CommandIdempotencyInvariantError(id);
                await playerKeys.authenticatedCommand(player, id, row.sealed, row.request_hash);
                Object.assign(row, await playerKeys.openReferee(player, id, row));
              }
              if (typeof row.hash === "string") warningActHash = row.hash;
              if (row.prepared && row.answer) saved = row;
            }
            if (
              physicalBranch &&
              caller &&
              request.command.type === "visitor.care" &&
              fields.confirmCommandId.startsWith("fork-fatal:")
            ) {
              const question = await inheritedFatalQuestion(
                this.client,
                locked.document.state,
                caller,
                locked.coveredHeadSequence,
              );
              if (question?.command_id === fields.confirmCommandId)
                inheritedFatalScene = question.scene;
            }
          }
          // A preview still needs the caller's evidence at the cut to keep an
          // answering resident attending, even though it creates no new meetings.
          const meeting = learning?.meeting?.(
            { ...locked, ...visiting },
            visiting.visitorAnchor
              ? []
              : dueLearners(
                  locked,
                  [],
                  () => true,
                  learning.through ?? locked.document.state.simulationTime,
                ),
          );
          const encounterActors = meeting?.actors ?? learning?.encounters;
          const encounters = encounterActors?.length
            ? await readDeedEvidence(
                this.client,
                { ...key, worldId: request.command.target.worldId },
                encounterActors,
                physicalBranch,
                undefined,
                meeting?.holders,
              )
            : undefined;
          if (encounters === "malformed-row") learnedFailure = "malformed-row";
          // A step can expose a second pickup in a sealed round. Each retry supplies
          // every newly requested witness, including a negative read, under the same lock.
          const checked = new Set<string>();
          const evidence: NonNullable<LockedPartitionState["guardEvidence"]>[number][] = [];
          const guardEvidenceFor = (ids: readonly string[]) => {
            const missing = ids.filter((id) => !checked.has(id) && learning?.guardsProperty?.(id));
            if (missing.length) throw new GuardRead(missing);
            return evidence;
          };
          let stepped: WorldCommandAppend;
          const gameTables = new Map<string, GameTable | null>();
          try {
            const stepOnce = () =>
              step({
                ...(opened.utilityAnswer != null ? { utilityAnswer: opened.utilityAnswer } : {}),
                ...(warningActHash ? { warningActHash } : {}),
                ...(inheritedFatalScene && { inheritedFatalScene }),
                ...(characterAnswer != null && {
                  characterAnswers: characterAnswer as NonNullable<
                    LockedPartitionState["characterAnswers"]
                  >,
                }),
                ...(saved
                  ? {
                      refereeDecision: {
                        prepared: decodeCanonicalNode(saved.prepared),
                        answer: saved.answer,
                      } as NonNullable<LockedPartitionState["refereeDecision"]>,
                    }
                  : {}),
                ...locked,
                ...(taken && { takenBack: returned ? { ...taken, returned } : taken }),
                // The kernel checks the whole of a state it is handed decoded. A visitor's act decides
                // beside the kernel, so its world opens here, which checks the same.
                // An exclusion may cause another player's move, which reads the preceding act's document.
                ...(isVisitorCommand(request.command.type) &&
                !standing.length &&
                !(
                  visiting.visitorRoles &&
                  (request.command.payload as { action?: { kind?: unknown } })?.action?.kind ===
                    "exclude"
                )
                  ? { live: new LivePartition(locked.document) }
                  : {}),
                ...visiting,
                ...(elsewhere && { elsewhere }),
                ...(recallElsewhere && { recallElsewhere }),
                ...admission,
                ...confirmed,
                ...(sharedWorld && { sharedWorld }),
                // One who came in after the point is not in the world it went back to, and agreed from here.
                ...(back?.aggregate !== undefined && {
                  visitorAnchor: visiting.visitorAnchor ?? asker?.anchor ?? null,
                }),
                ...admitted,
                ...(remote && { restoreElsewhere: remote }),
                ...(physicalBranch ? { physicalBranch: true } : {}),
                ...(changesetId !== undefined
                  ? { branchAuthoringAuthorized: true, branchPriorRule }
                  : {}),
                ...(!physicalBranch &&
                request.authorityDecision.inputs.promotion &&
                /^world\.(?:environment|resource)\.seed$|^world\.(?:entity|component|relationship|portal|space|schedule|policy-reference|asset-binding)\.(?:create|update|remove)$|^world\.rule\.(?:put|remove)$|^world\.space\.move$/u.test(
                  request.command.type,
                )
                  ? { livePromotionAuthorized: true as const, branchPriorRule }
                  : {}),
                policyProposalAuthorized,
                ...(nameTaken ? { nameTaken } : {}),
                clockPolicy,
                ...(witnessedLead ? { witnessedLead } : {}),
                ...(encounters &&
                  encounters !== "malformed-row" &&
                  encounterActors && { encounters, encounterActors }),
                ...(learning?.guardsProperty && { guardEvidenceFor }),
                ...DecisionRead.check(learning, learners),
                learnedActors: learners,
                ...(deals && { deals }),
                ...(discretion &&
                  discretion !== "malformed-row" &&
                  learning?.discretion && {
                    discretion: { ...discretion, personaId: learning.discretion.personaId },
                  }),
                ...(guardEvidence && guardEvidence !== "malformed-row" && { guardEvidence }),
                ...(learned === undefined || learned === "malformed-row" ? {} : { learned }),
                ...(gameTables.size ? { gameTables } : {}),
              });
            for (;;) {
              try {
                stepped = stepOnce();
                break;
              } catch (error) {
                if (error instanceof DecisionRead) {
                  learners.push(...error.actors);
                  learners.sort();
                  learned = await readLearnedCognition(
                    this.client,
                    { ...key, worldId: request.command.target.worldId },
                    learners,
                    physicalBranch,
                  );
                  if (learned === "malformed-row") learnedFailure = "malformed-row";
                  continue;
                }
                if (error instanceof GuardRead) {
                  const read = await readGuardEvidence(
                    this.client,
                    { ...key, worldId: request.command.target.worldId },
                    error.actors,
                    physicalBranch,
                  );
                  if (read === "malformed-row") learnedFailure = "malformed-row";
                  else evidence.push(...read);
                  for (const id of error.actors) checked.add(id);
                  continue;
                }
                if (!(error instanceof GameTableForgottenError) || gameTables.has(error.key))
                  throw error;
                gameTables.set(error.key, await readGameTable(this.client, key, error.key));
              }
            }
          } catch (error) {
            if (
              !(
                error instanceof CharactersPrepared ||
                error instanceof RefereePrepared ||
                error instanceof UtilityPrepared
              )
            )
              throw error;
            if (error instanceof CharactersPrepared) {
              // Resolve outside the transaction with the same private snapshot as the menu.
              const memory =
                !physicalBranch && error.remember?.length
                  ? await readCharacterMemory(this.client, place, error.remember, error.focus)
                  : undefined;
              // A memory can name a player who is now in another place of the world.
              const players = await playerMentions(this.client, place);
              return new CharactersPrepared(error.recorded, () => error.resolve(memory, players));
            }
            return error;
          }
          // The journal went back in this transaction, so an undo that is not recorded must not stand.
          if (taken && !("refused" in taken) && stepped.outcome !== "committed")
            throw new Error("a save or undo was refused after the journal changed");
          unshown = unshownCommit(request, stepped, locked);
          learnedFailure ??= stepped.learnedReadFailure;
          idleExceeded = Date.now() - stepStarted >= this.timeouts.idleInTransactionTimeoutMs;
          if (stage === "after-kernel") throw new WorldCommandFaultInjectedError(stage);
          if (stepped.outcome === "committed")
            captured = await insertDecisionCognitionReads(
              this.client,
              key,
              writer,
              stepped.cognitionReads ?? [],
              physicalBranch ? undefined : stepped.utilityInputs,
            );
          return stepped;
        });
        if (append instanceof UtilityPrepared) {
          const claim = await this.client.query(
            `UPDATE clockgrove.command_receipts SET utility_dispatch=$3::jsonb
              WHERE tenant_id=$1 AND command_id=$2 AND status='pending' AND utility_answer IS NULL
                AND (utility_dispatch IS NULL OR utility_dispatch=$3::jsonb AND $4)
              RETURNING command_id`,
            [
              request.authorization.tenantId,
              request.command.commandId,
              JSON.stringify({
                route: request.route,
                principalId: request.authorization.principalId,
                authorityDecisionId: request.authorityDecision.authorityDecisionId,
                ...(append.held && { held: true }),
              }),
              append.held,
            ],
          );
          if (!claim.rows.length) throw new Error("Utility dispatch already claimed");
          return append;
        }
        if (append instanceof CharactersPrepared || append instanceof RefereePrepared) {
          const kind = append instanceof CharactersPrepared ? "character" : "referee";
          const prepared = encodeCanonicalNode(append.recorded);
          const claim = await this.client.query(
            `UPDATE clockgrove.command_receipts SET ${kind}_dispatch=$3::jsonb
              WHERE tenant_id=$1 AND command_id=$2 AND status='pending' AND ${kind}_dispatch IS NULL
              RETURNING command_id`,
            [
              request.authorization.tenantId,
              request.command.commandId,
              JSON.stringify({
                route: request.route,
                principalId: request.authorization.principalId,
                authorityDecisionId: request.authorityDecision.authorityDecisionId,
                prepared: dispatchKeys
                  ? await dispatchKeys.sealDispatch(
                      player,
                      request.command.commandId,
                      `${kind}-prepared`,
                      prepared,
                    )
                  : prepared,
              }),
            ],
          );
          if (!claim.rows.length) throw new Error(`${kind} dispatch already claimed`);
          return append;
        }
        if (
          !physicalBranch &&
          request.command.type === "actor.policy-propose" &&
          append.outcome === "committed"
        ) {
          await insertDecisionCognitionReads(
            this.client,
            key,
            {
              commandId: request.command.commandId,
              principalId: request.authorization.principalId,
              authorityDecisionId: request.authorityDecision.authorityDecisionId,
            },
            [proposalCitation(request, append)],
          );
        }
        if (request.writing !== undefined && append.outcome === "committed")
          await holdMediaWriting(this.client, request, request.writing);
        if (append.outcome === "committed")
          for (const writing of append.residentWritings ?? [])
            await holdMediaWriting(this.client, request, writing);
        const appendCommand = () =>
          queryInParts(
            this.client,
            `SELECT clockgrove.append_command($1::jsonb, $2::text) AS result`,
            [
              encodeAppend(request, append, () =>
                decodeStateRows(record(aggregate, "partition state").rows),
              ),
              appendStage,
            ],
          );
        const appended = writesVisitorEvidence(append.events)
          ? await withVisitorEvidence(this.client, request.authorization, appendCommand)
          : await appendCommand();
        written = append;

        // The graph the committed events project, in this transaction, as the world's system
        // principal (issue 543); the caller's authorization is restored after it.
        if (append.outcome === "committed" && append.graph !== undefined) {
          await writeWorldGraphInTransaction(
            this.client,
            {
              tenantId: request.authorization.tenantId,
              worldId: request.command.target.worldId,
              timelineId: request.command.target.timelineId,
            },
            append.graph,
            request.authorization,
          );
        }
        if (append.elsewhere?.length) {
          if (!restored || !placeCognition || !append.clockPolicy)
            throw new Error("missing restored places");
          otherPlaces = await recordUndo(
            this.client,
            place,
            append.clockPolicy,
            append.elsewhere,
            restored,
            placeCognition,
          );
        } else if (append.clockPolicy !== undefined) {
          await this.client.query(
            `UPDATE clockgrove.partition_states SET clock_policy = $4::jsonb
              WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3`,
            [
              key.tenantId,
              key.timelineId,
              key.partitionId,
              JSON.stringify(encodeCanonicalNode(append.clockPolicy)),
            ],
          );
        }
        if (request.command.type === "visitor.join")
          await this.client.query("SELECT clockgrove.settle_entry($1,$2,$3,$4)", [
            request.authorization.tenantId,
            request.command.target.worldId,
            request.command.target.timelineId,
            append.outcome === "committed",
          ]);
        if (permanent && append.outcome === "committed") await giveUpReturn(true);
        if (removing) {
          if (append.outcome !== "committed") throw new AuthorizationRefusedError("leave refused");
          await removal(removing);
        }
        return decodeResult(appended.rows[0]);
      });
      if (
        completed instanceof CharactersPrepared ||
        completed instanceof RefereePrepared ||
        completed instanceof UtilityPrepared
      )
        throw completed;
      result = completed;
    } catch (error) {
      const mapped = mapDatabaseError(error, request);
      // An alarm, catch-up or due-work command answers no request, so no `*_answered` record carries
      // its conflict; a client command's conflict is in its `world_command_answered` record.
      if (mapped instanceof JournalRevisionConflictError && family === "autonomous")
        recordMetric(this.metrics, {
          name: "autonomous_conflicts",
          tenantId: request.authorization.tenantId,
          worldId: request.command.target.worldId,
          label: mapped.kind,
          value: 1,
        });
      if (mapped === error && idleExceeded) throw new JournalTimeoutError("idle");
      throw mapped;
    }
    if (captured !== undefined) {
      const remember = captured;
      await afterWorldCommandCommit(this.client, async () => remember());
    }
    const point = {
      tenantId: request.authorization.tenantId,
      worldId: request.command.target.worldId,
      label: family,
    };
    recordMetric(this.metrics, {
      ...point,
      name: "journal_latency_ms",
      value: Date.now() - started,
    });
    if (lockWaitMs !== undefined)
      recordMetric(this.metrics, { ...point, name: "lock_wait_ms", value: lockWaitMs });
    if (learnedFailure !== undefined)
      recordMetric(this.metrics, {
        tenantId: point.tenantId,
        worldId: point.worldId,
        name: "learned_read_failures",
        label: learnedFailure,
        value: 1,
      });
    if (written !== undefined) {
      // Rows `append_command` wrote, from the append in memory: the state document is the one
      // projection row (issue 649), and schedules count completed plus new rows.
      const { done, put } = written.schedules ?? { done: [], put: [] };
      const value = written.events.length;
      const inputs = written.inputs === undefined ? {} : { count: written.inputs };
      recordMetric(this.metrics, { ...point, name: "command_events_written", value, ...inputs });
      recordMetric(this.metrics, {
        ...point,
        name: "command_projection_rows_written",
        value: written.state === undefined ? 0 : 1,
      });
      recordMetric(this.metrics, {
        ...point,
        name: "command_schedules_written",
        value: done.length + put.length,
      });
      recordMetric(this.metrics, {
        ...point,
        name: "command_dispatches_written",
        value: written.dispatches?.length ?? 0,
      });
    }

    if (written?.perceptions !== undefined && result.outcome !== "rejected") {
      const consolidationCadence = consolidationCadenceOf(request, written);
      result = {
        ...result,
        perceptions: written.perceptions,
        ...(consolidationCadence && { consolidationCadence }),
      };
    }
    if (this.testHooks.afterCommit || this.notifier)
      await afterWorldCommandCommit(this.client, async () => {
        await this.testHooks.afterCommit?.();
        const notifier = this.notifier;
        if (!notifier) return;
        const notify = async (...args: Parameters<JournalPostCommitNotifier["notify"]>) => {
          try {
            await notifier.notify(...args);
          } catch {
            // Dispatch intent is already canonical; reconciliation owns recovery.
          }
        };
        const kind = physicalBranch ? "branch" : "live";
        await notify(result, unshown, kind, written !== undefined, written?.startingThings);
        // Each other place appended a fresh, visible clock control event.
        if (otherPlaces)
          await Promise.all(otherPlaces.map((other) => notify(other, undefined, kind, true)));
      });
    return result;
  }
}

const hashOf = (value: unknown) => computePayloadHash(value).slice("sha256:".length);

/** The recorded evaluation a policy proposal names, when its ID and shape are a proposal's. */
export function proposedEvaluation(
  request: JournalExecuteRequest,
): { evaluationId: string; hash: string; actorId: string } | undefined {
  const { payload, commandId, attribution } = request.command;
  const { evaluationId, proposal } =
    typeof payload === "object" && payload !== null && !Array.isArray(payload)
      ? (payload as { evaluationId?: unknown; proposal?: unknown })
      : {};
  return typeof evaluationId === "string" &&
    proposal !== undefined &&
    commandId === evaluationId.replace("policy-evaluation:", "policy-command:")
    ? { evaluationId, hash: hashOf(proposal), actorId: attribution.effectiveActorId }
    : undefined;
}

/** Whether the caller's own run recorded the evaluation a policy proposal names. With `lock`, its
 * session stays as it is until the transaction ends. */
export async function proposalRecorded(
  client: PostgreSqlClient,
  request: JournalExecuteRequest,
  lock: boolean,
): Promise<boolean> {
  const proposed = proposedEvaluation(request);
  if (proposed === undefined) return false;
  const { rows } = await client.query(
    `SELECT 1 FROM clockgrove.run_steps step
        JOIN clockgrove.agent_runs run USING (tenant_id,run_id,session_id)
        JOIN clockgrove.conversation_sessions session USING (tenant_id,session_id)
        WHERE step.tenant_id=$1 AND step.evaluation_id=$2 AND step.kind='policy_evaluation'
          AND step.outcome_code='evaluated' AND step.status='succeeded'
          AND step.policy_proposal_hash=$3 AND run.world_id=$4 AND run.timeline_id=$5
          AND run.partition_id=$6 AND run.actor_id=$7 AND run.principal_id=$8
          AND session.actor_id=run.actor_id AND session.world_id=run.world_id
          AND session.timeline_id=run.timeline_id AND session.state IN ('active','archived')
          AND clockgrove.runtime_actor_memory_reader(session.tenant_id,session.world_id,session.timeline_id,session.actor_id)
          ${lock ? "FOR NO KEY UPDATE OF session" : ""}`,
    [
      request.authorization.tenantId,
      proposed.evaluationId,
      proposed.hash,
      request.command.target.worldId,
      request.command.target.timelineId,
      request.route!.partitionId,
      proposed.actorId,
      request.authorization.principalId,
    ],
  );
  return rows.length === 1;
}

/** The private record a committed policy proposal leaves: the evaluation it acted on. */
export function proposalCitation(
  request: JournalExecuteRequest,
  append: WorldCommandAppend,
): EncodedDecisionCognitionReads {
  const objectId = request.command.attribution.effectiveActorId;
  const simulationTime = BigInt((append.stableResult as { simulationTime: string }).simulationTime);
  const document = {
    kind: "clockgrove.decision-cognition-reads",
    version: 1,
    objectId,
    inputRevision: BigInt((append.projectionDelta as { fromRevision: string }).fromRevision),
    simulationTime,
    reads: [],
    evaluationId: (request.command.payload as { evaluationId: string }).evaluationId,
  };
  return {
    draftIndex: 0,
    objectId,
    simulationTime,
    documentVersion: 1,
    document: encodeCanonicalNode(document),
    readsHash: hashOf(document),
  };
}

/**
 * The offer a Lead answers, as its named recipient perceived it: read by that perception's
 * (tenant_id, event_id) primary key, in the world owner's step. Neither row ever changes, so what is
 * found once stays true. The offer precedes its ordinary movement events.
 */
export async function readWitnessedLead(
  client: PostgreSqlClient,
  key: WorldPartitionScope,
  lead: NonNullable<WorldLearningRead["lead"]>,
): Promise<LockedPartitionState["witnessedLead"]> {
  const found = await client.query(
    `SELECT offered.payload FROM clockgrove.cognitive_events AS p
       JOIN clockgrove.events AS offered ON offered.tenant_id=p.tenant_id AND offered.event_id=p.payload->>'sourceEventId'
       WHERE p.tenant_id=$1 AND p.world_id=$2 AND p.timeline_id=$3 AND p.actor_id=$4 AND p.event_id=$5
         AND p.event_type='PerceptionRecorded' AND p.schema_version=2
         AND p.payload->>'sourceEventType'='social.lead-offered' AND p.payload->>'detailLevel'='full'
         AND p.payload->'perceived'->>'actorId'=$6 AND p.payload->'perceived'->>'targetId'=$4
         AND offered.world_id=$2 AND offered.timeline_id=$3 AND offered.partition_id=$7
         AND offered.command_id=$8 AND offered.event_type='social.lead-offered'`,
    [
      key.tenantId,
      key.worldId,
      key.timelineId,
      lead.recipientId,
      lead.perceptionId,
      lead.guideId,
      key.partitionId,
      lead.invitationId,
    ],
  );
  if (found.rows.length !== 1) return undefined;
  const row = record(found.rows[0], "invitation");
  const event = record(
    decodeCanonicalNode(record(row.payload, "invitation payload").kernelEvent),
    "invitation event",
  );
  return {
    guideId: lead.guideId,
    recipientId: lead.recipientId,
    invitationId: lead.invitationId,
    movementId: text(record(event.payload, "offered route"), "movementId"),
  };
}

/** What a place's owner keeps of one actor's learned cognition. */
export interface HeldLearnedCognition extends StoredLearnedCognition {
  /**
   * The actor's newest event that changes what a decision reads (`actor_sequence`, 0 for none), plus
   * how many deleted things the world forgot. Each only grows, so the sum changes when either does.
   */
  readonly version: bigint;
}

/**
 * The learned cognition of `actorIds` for a live place's owner, each actor's with its version, in the
 * world owner's step of one snapshot. A row that does not decode reads as `malformed-row`.
 */
export async function readHeldLearnedCognition(
  client: PostgreSqlClient,
  key: Pick<WorldPartitionScope, "tenantId" | "worldId" | "timelineId">,
  actorIds: readonly string[],
  owner?: RuntimeAuthorizationContext,
): Promise<ReadonlyMap<string, HeldLearnedCognition> | "malformed-row"> {
  // When only learned inputs are missing, take their versions in the same
  // statement snapshot. A wider visitor lookup already owns a repeatable read.
  const held =
    owner &&
    (await authorizedRead(
      client,
      owner,
      `SELECT (SELECT json_agg(value) FROM (${liveLearnedSql()}) value) AS learned,
            (SELECT json_agg(fence) FROM (${learnedVersionsSql}) fence) AS versions
       FROM (SELECT set_config('app.world_step',$2,true),set_config('app.world_step_timeline',$3,true)
               WHERE caller.tenant=$1 OFFSET 0) step`,
      [key.tenantId, key.worldId, key.timelineId, actorIds, LEARNED_READ_LIMIT],
    ));
  const row = held?.rows[0] as { learned: unknown[] | null; versions: unknown[] } | undefined;
  if (owner && !row) throw new Error("missing learned snapshot");
  const learned = row
    ? decodeLearned(row.learned ?? [])
    : await readLearnedCognition(client, key, actorIds);
  if (learned === "malformed-row") return learned;
  const versions = row ? { rows: row.versions } : await learnedVersions(client, key, actorIds);
  return new Map(
    versions.rows.map((value) => {
      const row = record(value, "learned version");
      const actorId = text(row, "actor_id");
      const own = ({ provenance }: { provenance: { ownerActorId: string } }) =>
        provenance.ownerActorId === actorId;
      return [
        actorId,
        {
          version: BigInt(text(row, "version")),
          beliefs: learned.beliefs.filter(own),
          episodes: learned.episodes.filter(own),
        },
      ];
    }),
  );
}

/** The learning actors that hold a pending decision schedule in the locked partition, in ID order. */
export function dueLearners(
  locked: LockedPartitionState,
  actorIds: readonly string[],
  decides?: WorldLearningRead["decides"],
  through?: bigint,
): string[] {
  if (!decides && !actorIds.length) return [];
  const due = new Set<string>();
  const target = locked.continuation?.record.originCommand.payload;
  const until =
    target &&
    typeof target === "object" &&
    "targetTime" in target &&
    typeof target.targetTime === "bigint"
      ? target.targetTime
      : through;
  for (const item of locked.document.schedules) {
    if (until !== undefined && item.dueAt > until) break;
    if (item.kind === "world.decision") due.add(String(item.payload.objectId));
  }
  return decides
    ? [...due].filter(decides).sort()
    : [...new Set(actorIds)].filter((id) => due.has(id)).sort();
}

/** Reads learned inputs under the supplied timeline and privacy ceiling in its own transaction. */
export async function readTimelineLearnedCognition(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  key: Pick<WorldPartitionScope, "tenantId" | "worldId" | "timelineId">,
  actorIds: readonly string[],
): Promise<StoredLearnedCognition | "malformed-row"> {
  return withClientTransaction(client, { authorization, begin: "BEGIN READ ONLY" }, async () => {
    const branch = await client.query(
      "SELECT 1 FROM clockgrove.fork_manifests WHERE tenant_id = $1 AND world_id = $2 AND branch_timeline_id = $3",
      [key.tenantId, key.worldId, key.timelineId],
    );
    return readLearnedCognition(client, key, actorIds, branch.rows.length > 0);
  });
}

/** Leaves out what was learned from a photo or recording since deleted, once a world has any. */
export const stillRemembered = (event: string) =>
  `AND ((SELECT clockgrove.media_epoch($1, $2)) = 0 OR NOT clockgrove.about_erased_media($1, $2, ${event}))`;

/** Only an accessible episode can bring its owner's perception back to the table.
 * As in actor_memory_recall, watching a whisper does not convey its words. */
async function readCharacterMemory(
  client: PostgreSqlClient,
  key: WorldPartitionScope,
  actors: readonly string[],
  focus: CharactersPrepared["focus"],
) {
  // Keep the extracted ids on the outside of each lateral lookup. Under RLS,
  // a JSON expression in the join condition can turn an id probe into an actor scan.
  // Give the planner the actual actor count instead of the recordset default of 100.
  const result = await client.query(
    `SELECT actor."actorId" AS actor_id, recent.priority, p.payload,
            CASE WHEN e.event_type='visitor.commons' AND e.payload#>>'{fact,action}' IN ('play','game-ended')
                 THEN e.payload#>>'{fact,says}'
              WHEN e.event_type='visitor.media' AND NOT e.payload ? 'mediaId' THEN e.payload->>'text'
              WHEN e.event_type='VisitorSpeech' AND (e.payload->>'speakerActorId' = actor."actorId"
              OR e.payload->>'kind' IN ('say','emote') AND e.payload->'witnesses' ? actor."actorId"
              OR e.payload->>'kind' = 'whisper' AND e.payload->>'recipientActorId' = actor."actorId"
                 AND NOT e.payload ? 'recipientUnheard')
              THEN e.payload->>'text' END AS words
       FROM (
         SELECT * FROM jsonb_to_recordset($4::jsonb) a("actorId" text, people text[], subjects text[])
         LIMIT jsonb_array_length($4::jsonb)
       ) actor
       CROSS JOIN LATERAL (
         SELECT candidate.event_id, candidate.actor_sequence, min(focus.priority) AS priority
         FROM (
           SELECT unnest(actor.people) AS subject, 0 AS priority
           UNION ALL SELECT unnest(actor.subjects), 1
           UNION ALL SELECT 'recent', 2
         ) focus
         CROSS JOIN LATERAL clockgrove.resident_page(
           $1,$2,$3,actor."actorId",focus.subject,9223372036854775807,$5
         ) candidate
         GROUP BY candidate.event_id, candidate.actor_sequence
       ) recent
       CROSS JOIN LATERAL (
         SELECT episode.payload#>>'{perceptionIds,0}' AS perception_id,
                episode.payload->>'sourceEventId' AS source_id
           FROM clockgrove.cognitive_events episode
         WHERE episode.tenant_id=$1 AND episode.event_id=recent.event_id
        AND episode.world_id=$2 AND episode.timeline_id=$3 AND episode.actor_id=actor."actorId"
        OFFSET 0
       ) episode
       CROSS JOIN LATERAL (
         SELECT p.payload, p.payload->>'sourceEventId' AS source_id FROM clockgrove.cognitive_events p
         WHERE p.tenant_id=$1 AND p.world_id=$2 AND p.timeline_id=$3 AND p.actor_id=actor."actorId"
        AND p.event_type='PerceptionRecorded' AND p.schema_version=2
        AND p.event_id=episode.perception_id
        AND p.payload->>'sourceEventId'=episode.source_id
        OFFSET 0
       ) p
       LEFT JOIN LATERAL (
         SELECT e.payload,e.event_type FROM clockgrove.events e
         WHERE e.tenant_id=$1 AND e.world_id=$2 AND e.timeline_id=$3
        AND e.event_id=p.source_id AND e.event_type IN ('VisitorSpeech','visitor.commons','visitor.media')
        AND p.payload->>'detailLevel'='full' AND e.event_type=p.payload->>'sourceEventType' AND e.privacy_class='public_scene'
        OFFSET 0
       ) e ON true
      ORDER BY actor."actorId", recent.priority, recent.actor_sequence DESC`,
    [
      key.tenantId,
      key.worldId,
      key.timelineId,
      JSON.stringify(actors.map((actorId) => ({ actorId, ...focus?.(actorId) }))),
      LEARNED_READ_LIMIT,
    ],
  );
  const memories = new Map<
    string,
    { perception: ReturnType<typeof decodePerceptionRecorded>; words?: string; priority: number }[]
  >();
  for (const value of result.rows) {
    const row = record(value, "game memory");
    const actor = String(row.actor_id);
    try {
      const perception = decodePerceptionRecorded(row.payload);
      if (perception.provenance.ownerActorId !== actor) continue;
      const items = memories.get(actor) ?? [];
      items.push({
        perception,
        priority: Number(row.priority),
        ...(typeof row.words === "string" && { words: row.words }),
      });
      memories.set(actor, items);
    } catch (error) {
      if (!(error instanceof ContractDecodeError || error instanceof TypeError)) throw error;
    }
  }
  return memories;
}

const inheritedBeliefs = `WITH ${COGNITIVE_OVERLAY_CTE},
     inherited_beliefs AS (
       SELECT DISTINCT ON (event.actor_id, event.payload->>'beliefId')
              event.actor_id, event.payload->>'beliefId' AS belief_id, event.payload,
              event.event_id AS revision_event_id
         FROM cognitive_overlay event
        WHERE event.timeline_id <> $3 AND event.event_type = 'BeliefRevised'
          AND event.schema_version = 2 AND event.actor_id = ANY($4::text[])
        ORDER BY event.actor_id, event.payload->>'beliefId', (event.payload->>'revision')::integer DESC
     ),
     held_beliefs AS (
       SELECT actor_id, belief_id, status, confidence, payload, revision_event_id
         FROM clockgrove.actor_beliefs WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3
       UNION ALL
       SELECT inherited.actor_id, inherited.belief_id, inherited.payload->>'status',
              (inherited.payload->>'confidence')::integer, inherited.payload,
              inherited.revision_event_id
         FROM inherited_beliefs inherited
        WHERE NOT EXISTS (SELECT 1 FROM clockgrove.actor_beliefs local
          WHERE local.tenant_id = $1 AND local.world_id = $2 AND local.timeline_id = $3
            AND local.actor_id = inherited.actor_id AND local.belief_id = inherited.belief_id)
     )`;

/** Current deeds, plan reports and outgoing ties, scoped to the asker for a discretion request. */
async function readDeedEvidence(
  client: PostgreSqlClient,
  key: Pick<WorldPartitionScope, "tenantId" | "worldId" | "timelineId">,
  actors: readonly string[],
  branch: boolean,
  personaId?: string,
  holders: readonly string[] = actors,
) {
  // Read ties only to possible listeners, helpers and the people named by these deeds.
  const targets = (column: string) =>
    personaId === undefined
      ? `(${column}=ANY($4::text[]) OR ${column} IN (SELECT payload->'deed'->'doer'->>'personId' FROM recent))`
      : `${column}=$5`;
  const edges = branch
    ? `SELECT DISTINCT ON (actor_id,payload->>'relationshipId') payload,event_id AS revision_event_id
         FROM cognitive_overlay
        WHERE actor_id=ANY($4::text[]) AND event_type='RelationshipRevised'
          AND ${targets("payload->>'toActorId'")}
        ORDER BY actor_id,payload->>'relationshipId',read_sequence DESC`
    : `SELECT payload,revision_event_id FROM clockgrove.actor_relationships
        WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3
          AND actor_id=ANY($4::text[]) AND ${targets("to_actor_id")}`;
  // Keep the ordinary decision bound per resident, applied after filtering to the asker.
  const result = await client.query(
    `${branch ? `${inheritedBeliefs},` : "WITH"} recent AS (
     SELECT held.payload FROM unnest($7::text[]) AS actor(actor_id)
     CROSS JOIN LATERAL (
       (SELECT belief.payload FROM ${branch ? "held_beliefs" : "clockgrove.actor_beliefs"} AS belief
        WHERE ${branch ? "" : "belief.tenant_id=$1 AND belief.world_id=$2 AND belief.timeline_id=$3 AND"}
          belief.actor_id=actor.actor_id AND belief.status IN ('active','weakened','consolidated')
          AND belief.confidence > 0 AND coalesce(belief.payload->>'evidenceStatus','') <> 'contradicted'
          AND belief.payload ? 'deed' AND ($5::text IS NULL OR belief.payload->'deed'->'doer'->>'personId'=$5)
          ${stillRemembered("belief.revision_event_id")}
        ORDER BY (belief.payload->'deed'->>'at')::bigint DESC,
                 (belief.payload->'deed'->>'atRevision')::numeric DESC NULLS LAST, belief.belief_id
        LIMIT $6)
       UNION ALL
       (SELECT belief.payload FROM ${branch ? "held_beliefs" : "clockgrove.actor_beliefs"} AS belief
        WHERE $5::text IS NULL AND ${branch ? "" : "belief.tenant_id=$1 AND belief.world_id=$2 AND belief.timeline_id=$3 AND"}
          belief.actor_id=actor.actor_id AND belief.status IN ('active','weakened','consolidated')
          AND belief.confidence > 0 AND coalesce(belief.payload->>'evidenceStatus','') <> 'contradicted'
          AND belief.payload ? 'plan' ${stillRemembered("belief.revision_event_id")}
        ORDER BY (belief.payload->'plan'->>'at')::bigint DESC, belief.belief_id
        LIMIT $6)
     ) AS held)
     SELECT 'belief' AS kind, payload FROM recent
     UNION ALL
     SELECT 'edge' AS kind, edge.payload FROM (${edges}) AS edge
      WHERE true ${stillRemembered("edge.revision_event_id")}`,
    [
      key.tenantId,
      key.worldId,
      key.timelineId,
      actors,
      personaId ?? null,
      LEARNED_READ_LIMIT,
      holders,
    ],
  );
  return decodeDeeds(result.rows);
}

/** The live look reads the same evidence as a resident answer in its snapshot statement. */
export function decodeShopDeeds(rows: unknown) {
  if (!Array.isArray(rows)) throw new TypeError("Missing shop evidence");
  const deeds = decodeDeeds(rows);
  if (deeds === "malformed-row") throw new TypeError("Invalid resident evidence");
  return deeds;
}

function decodeDeeds(rows: readonly unknown[]) {
  try {
    const beliefs = [];
    const relationships = [];
    for (const value of rows) {
      const row = record(value, "deed evidence");
      if (row.kind === "belief") beliefs.push(decodeBeliefRevised(row.payload));
      else relationships.push(decodeRelationshipRevised(row.payload));
    }
    return { beliefs, relationships };
  } catch (error) {
    if (error instanceof ContractDecodeError || error instanceof TypeError)
      return "malformed-row" as const;
    throw error;
  }
}

/**
 * Deeds and ties for a resident’s answer, or for several residents dealing with one persona. Read as the
 * world owner: the caller tells the visitor only what the resident says.
 */
export async function readResidentDeeds(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  key: Pick<WorldPartitionScope, "tenantId" | "worldId" | "timelineId">,
  actor: string | { readonly actors: readonly string[]; readonly personaId: string },
) {
  return withClientTransaction(client, { authorization, begin: "BEGIN READ ONLY" }, async () => {
    const branch = await client.query(
      "SELECT 1 FROM clockgrove.fork_manifests WHERE tenant_id = $1 AND world_id = $2 AND branch_timeline_id = $3",
      [key.tenantId, key.worldId, key.timelineId],
    );
    return asWorldOwner(client, authorization, key, () =>
      readDeedEvidence(
        client,
        key,
        typeof actor === "string" ? [actor] : actor.actors,
        branch.rows.length > 0,
        typeof actor === "string" ? undefined : actor.personaId,
      ),
    );
  });
}

const learnedVersionsSql = `SELECT actor.actor_id, (
         SELECT (coalesce(max(learned.actor_sequence), 0) + clockgrove.media_epoch($1, $2))::text
           FROM clockgrove.cognitive_events AS learned
          WHERE learned.tenant_id = $1 AND learned.world_id = $2 AND learned.timeline_id = $3
            AND learned.actor_id = actor.actor_id
            AND learned.event_type = ANY (ARRAY['BeliefRevised'::text, 'ConsolidationRecorded'::text,
              'EpisodeAccessibilityChanged'::text, 'EpisodeRecorded'::text])
       ) AS version
       FROM unnest($4::text[]) AS actor (actor_id)`;

async function learnedVersions(
  client: PostgreSqlClient,
  key: Pick<WorldPartitionScope, "tenantId" | "worldId" | "timelineId">,
  actorIds: readonly string[],
) {
  const versions = await client.query(learnedVersionsSql, [
    key.tenantId,
    key.worldId,
    key.timelineId,
    actorIds,
  ]);
  return versions;
}

/** One repeatable snapshot for the placement decision and its batch's learned fence. */
export async function readHeldGuards(
  client: PostgreSqlClient,
  key: Pick<WorldPartitionScope, "tenantId" | "worldId" | "timelineId">,
  ids: readonly string[],
) {
  const beliefs = await readGuardEvidence(client, key, ids, false);
  if (beliefs === "malformed-row") return undefined;
  const versions = await learnedVersions(client, key, ids);
  return {
    beliefs,
    versions: new Map(
      versions.rows.map((value) => {
        const row = record(value, "guard version");
        return [text(row, "actor_id"), { version: BigInt(text(row, "version")) }] as const;
      }),
    ),
  };
}

/** Physical thresholds can advance a decision before its scheduled turn.
 * Each retry adds at least one dispatched resident to the checked snapshot. */
export class DecisionRead extends Error {
  constructor(readonly actors: readonly string[]) {
    super("Decision evidence required");
  }

  static check(learning: WorldLearningRead | undefined, learners: readonly string[]) {
    if (!learning?.decides) return {};
    const held = new Set(learners);
    return {
      checkDecisionActors: (actors: readonly string[]) => {
        const missing = [...new Set(actors)].filter(
          (id) => !held.has(id) && learning.decides?.(id),
        );
        if (missing.length) throw new DecisionRead(missing);
      },
    };
  }
}

export class GuardRead extends Error {
  constructor(readonly actors: readonly string[]) {
    super("Guard evidence required");
  }
}

/** One surviving witness to the guard condition suffices. Unrelated, higher confidence
 * memories must never displace it from a decision's bounded read. */
async function readGuardEvidence(
  client: PostgreSqlClient,
  key: Pick<WorldPartitionScope, "tenantId" | "worldId" | "timelineId">,
  actors: readonly string[],
  branch: boolean,
) {
  const result = await client.query(
    `${branch ? inheritedBeliefs : ""}
     SELECT held.payload FROM unnest($4::text[]) AS actor(actor_id)
     CROSS JOIN LATERAL (
       SELECT belief.payload FROM ${branch ? "held_beliefs" : "clockgrove.actor_beliefs"} AS belief
        WHERE ${branch ? "" : "belief.tenant_id = $1 AND belief.world_id = $2 AND belief.timeline_id = $3 AND"}
          belief.actor_id = actor.actor_id AND belief.status IN ('active','weakened','consolidated')
          AND belief.confidence > 0 AND coalesce(belief.payload->>'evidenceStatus','') <> 'contradicted'
          AND belief.payload->'deed'->>'ownerId' = actor.actor_id
          AND belief.payload->'deed'->>'allowed' IS NULL
          AND belief.payload->'proposition'->>'relation' IN ('forced','took','broke')
          ${stillRemembered("belief.revision_event_id")}
        ORDER BY belief.confidence DESC, belief.belief_id LIMIT 1
     ) AS held`,
    [key.tenantId, key.worldId, key.timelineId, actors],
  );
  try {
    return result.rows.map((row) => decodeBeliefRevised(record(row, "guard evidence").payload));
  } catch (error) {
    if (error instanceof ContractDecodeError || error instanceof TypeError) return "malformed-row";
    throw error;
  }
}

/**
 * The learned cognition a command's decisions read, as recorded when it starts: one statement, under
 * the world owner's ceiling, inside the command's transaction. For each actor, its held current
 * beliefs (`clockgrove.actor_beliefs`, `active` or `weakened`, most confident first, then belief ID),
 * its `contradicted` ones in the same order (the scorer's `believed-unavailable` test),
 * and its `direct` episodes that give it an entry (labelled `direct`, its own, with another
 * participant: the rows the fold turns into entries), in episode ID order, at most
 * `LEARNED_READ_LIMIT` of each: the kernel keeps at most that many entries per actor, highest value
 * then ref, so no decision reads past them. A row that does not decode reads as `malformed-row`.
 * Each reads its own index (`actor_beliefs_held`, `cognitive_events_direct_episodes`, migration 0095).
 * A world without rows reads none.
 */
export async function readLearnedCognition(
  client: PostgreSqlClient,
  key: Pick<WorldPartitionScope, "tenantId" | "worldId" | "timelineId">,
  actorIds: readonly string[],
  branch = false,
): Promise<StoredLearnedCognition | "malformed-row"> {
  const result = await client.query(
    branch
      ? `${inheritedBeliefs}
     SELECT 'belief' AS kind, held.payload
       FROM unnest($4::text[]) AS actor (actor_id)
       CROSS JOIN LATERAL (
         SELECT belief.payload FROM held_beliefs AS belief
          WHERE belief.actor_id = actor.actor_id AND belief.status IN ('active', 'weakened', 'consolidated')
            AND coalesce(belief.payload->>'evidenceStatus', '') <> 'contradicted'
            ${stillRemembered("belief.revision_event_id")}
          ORDER BY belief.confidence DESC, belief.belief_id
          LIMIT $5
       ) AS held
     UNION ALL
     SELECT 'belief' AS kind, refuted.payload
       FROM unnest($4::text[]) AS actor (actor_id)
       CROSS JOIN LATERAL (
         SELECT belief.payload FROM held_beliefs AS belief
          WHERE belief.actor_id = actor.actor_id AND (belief.status = 'contradicted' OR belief.payload->>'evidenceStatus' = 'contradicted')
            ${stillRemembered("belief.revision_event_id")}
          ORDER BY belief.confidence DESC, belief.belief_id
          LIMIT $5
       ) AS refuted
     UNION ALL
     SELECT 'episode' AS kind, recorded.payload
       FROM unnest($4::text[]) AS actor (actor_id)
       CROSS JOIN LATERAL (
         SELECT episode.payload FROM cognitive_overlay AS episode
          WHERE episode.tenant_id = $1 AND episode.world_id = $2
            AND episode.actor_id = actor.actor_id
            AND episode.event_type = 'EpisodeRecorded' AND episode.schema_version = 2
            AND NOT EXISTS (
              SELECT 1 FROM cognitive_overlay AS accessibility
               WHERE accessibility.tenant_id = episode.tenant_id
                 AND accessibility.world_id = episode.world_id
                 AND accessibility.actor_id = episode.actor_id
                 AND accessibility.event_type = 'EpisodeAccessibilityChanged'
                 AND accessibility.payload->>'episodeId' = episode.payload->>'episodeId'
                 AND accessibility.payload->>'accessibility' = 'inaccessible')
            AND episode.payload->'provenance'->>'epistemic' = 'direct'
            AND episode.payload->>'label' = 'direct'
            AND episode.payload->'provenance'->>'ownerActorId' = actor.actor_id
            AND EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(episode.payload->'participants') AS other (id)
               WHERE other.id <> actor.actor_id)
            ${stillRemembered("episode.event_id")}
          ORDER BY episode.event_id
          LIMIT $5
       ) AS recorded`
      : liveLearnedSql(),
    [key.tenantId, key.worldId, key.timelineId, actorIds, LEARNED_READ_LIMIT],
  );
  return decodeLearned(result.rows);
}

function liveLearnedSql() {
  return `SELECT 'belief' AS kind, held.payload
       FROM unnest($4::text[]) AS actor (actor_id)
       CROSS JOIN LATERAL (
         SELECT belief.payload FROM clockgrove.actor_beliefs AS belief
          WHERE belief.tenant_id = $1 AND belief.timeline_id = $3
            AND belief.actor_id = actor.actor_id AND belief.status IN ('active', 'weakened', 'consolidated')
            AND coalesce(belief.payload->>'evidenceStatus', '') <> 'contradicted'
            ${stillRemembered("belief.revision_event_id")}
          ORDER BY belief.confidence DESC, belief.belief_id
          LIMIT $5
       ) AS held
     UNION ALL
     SELECT 'belief' AS kind, refuted.payload
       FROM unnest($4::text[]) AS actor (actor_id)
       CROSS JOIN LATERAL (
         SELECT belief.payload FROM clockgrove.actor_beliefs AS belief
          WHERE belief.tenant_id = $1 AND belief.timeline_id = $3
            AND belief.actor_id = actor.actor_id AND (belief.status = 'contradicted' OR belief.payload->>'evidenceStatus' = 'contradicted')
            ${stillRemembered("belief.revision_event_id")}
          ORDER BY belief.confidence DESC, belief.belief_id
          LIMIT $5
       ) AS refuted
     UNION ALL
     SELECT 'episode' AS kind, recorded.payload
       FROM unnest($4::text[]) AS actor (actor_id)
       CROSS JOIN LATERAL (
         SELECT episode.payload FROM clockgrove.cognitive_events AS episode
          WHERE episode.tenant_id = $1 AND episode.world_id = $2 AND episode.timeline_id = $3
            AND episode.actor_id = actor.actor_id
            AND episode.event_type = 'EpisodeRecorded' AND episode.schema_version = 2
            AND NOT EXISTS (
              SELECT 1 FROM clockgrove.cognitive_events AS accessibility
               WHERE accessibility.tenant_id = episode.tenant_id
                 AND accessibility.world_id = episode.world_id
                 AND accessibility.timeline_id = episode.timeline_id
                 AND accessibility.actor_id = episode.actor_id
                 AND accessibility.event_type = 'EpisodeAccessibilityChanged'
                 AND accessibility.payload->>'episodeId' = episode.payload->>'episodeId'
                 AND accessibility.payload->>'accessibility' = 'inaccessible')
            AND episode.payload->'provenance'->>'epistemic' = 'direct'
            AND episode.payload->>'label' = 'direct'
            AND episode.payload->'provenance'->>'ownerActorId' = actor.actor_id
            AND EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(episode.payload->'participants') AS other (id)
               WHERE other.id <> actor.actor_id)
            ${stillRemembered("episode.event_id")}
          ORDER BY episode.event_id
          LIMIT $5
       ) AS recorded`;
}

function decodeLearned(rows: readonly unknown[]): StoredLearnedCognition | "malformed-row" {
  try {
    const beliefs = [];
    const episodes = [];
    for (const value of rows) {
      const row = record(value, "learned cognition");
      if (row.kind === "belief") beliefs.push(decodeBeliefRevised(row.payload));
      else episodes.push(decodeEpisodeRecorded(row.payload));
    }
    return { beliefs, episodes };
  } catch (error) {
    // The database admitted each row against its contract, so one that does not decode is corrupt
    // cognition. It never stops the physical world: the command reads no learned cognition.
    if (error instanceof ContractDecodeError || error instanceof TypeError) return "malformed-row";
    throw error;
  }
}

/** Clock columns checked against the latest journal event, with state and birth in scope. */
export const CLOCK_POLICY_COLUMNS = `state.clock_policy, state.fork_clock_policy, birth.clock_policy AS genesis_clock_policy,
            state.simulation_time::text AS simulation_time,
            (SELECT event.payload FROM clockgrove.events AS event
              WHERE event.tenant_id = state.tenant_id AND event.timeline_id = state.timeline_id
                AND event.partition_id = state.partition_id AND event.event_type = 'ClockPolicyChanged'
              ORDER BY event.partition_sequence DESC LIMIT 1) AS journal_clock_event`;

/**
 * Reads the committed policy under the caller's authorized transaction and existing state lock. The
 * fork barrier reads the same row inside `clockgrove.fork_barrier`; keep the two in step.
 */
export async function readTimelineClockPolicy(
  client: PostgreSqlClient,
  key: Pick<WorldPartitionScope, "tenantId" | "timelineId" | "partitionId">,
): Promise<TimelineClockPolicy> {
  const result = await client.query(
    `SELECT ${CLOCK_POLICY_COLUMNS}
       FROM clockgrove.partition_states AS state
       LEFT JOIN clockgrove_birth.world_birth_states AS birth USING (tenant_id, world_id, timeline_id)
      WHERE state.tenant_id = $1 AND state.timeline_id = $2 AND state.partition_id = $3`,
    [key.tenantId, key.timelineId, key.partitionId],
  );
  if (result.rows.length !== 1) throw new JournalRouteNotFoundError(key.partitionId);
  return clockPolicyOf(record(result.rows[0], "clock policy"));
}

/**
 * The policy of a row with `clock_policy`, `genesis_clock_policy` and `simulation_time`. With
 * `journal_clock_event` (the latest ClockPolicyChanged payload) the journal is canonical and the
 * stored column must equal it. Without it the stored column is trusted, and null means genesis: the
 * journal writes the column in the transaction that appends the change. Clock owner reads and place loads
 * include the journal event so a missing projection cannot reset the policy version.
 */
export function clockPolicyOf(row: Readonly<Record<string, unknown>>): TimelineClockPolicy {
  try {
    const stored =
      row.clock_policy === null
        ? undefined
        : decodeTimelineClockPolicy(decodeCanonicalNode(row.clock_policy));
    const genesis = () =>
      row.genesis_clock_policy === null && row.fork_clock_policy != null
        ? decodeTimelineClockPolicy(decodeCanonicalNode(row.fork_clock_policy))
        : createTimelineClockPolicy(
            decodeGenesisClockPolicy(decodeCanonicalNode(row.genesis_clock_policy)),
            BigInt(text(row, "simulation_time")),
            0n,
          );
    if (!("journal_clock_event" in row)) return stored ?? genesis();
    const canonical =
      row.journal_clock_event === null
        ? genesis()
        : decodeTimelineClockPolicy(
            decodeCanonicalNode(record(row.journal_clock_event, "clock event").clockPolicy),
          );
    if (
      stored !== undefined &&
      JSON.stringify(encodeCanonicalNode(stored)) !== JSON.stringify(encodeCanonicalNode(canonical))
    ) {
      throw new PartitionStateIntegrityError("malformed-document");
    }
    return canonical;
  } catch (error) {
    if (
      error instanceof TypeError ||
      error instanceof RangeError ||
      error instanceof SyntaxError ||
      error instanceof CanonicalNodeError ||
      error instanceof ContractDecodeError
    ) {
      throw new PartitionStateIntegrityError("malformed-document");
    }
    throw error;
  }
}

/** Even the preview needs the current keeper, which a place's memory cannot authorize. */
export function restoring(command: JournalExecuteRequest["command"]) {
  return (
    command.type === "visitor.use" &&
    (command.payload as { action?: { kind?: unknown } })?.action?.kind === "restore"
  );
}

/** Like removing a player, a private world follows its keeper even if a town owner visits. */
export async function mayRestore(
  client: PostgreSqlClient,
  scope: { tenantId: string; worldId: string },
  roles: readonly string[],
) {
  const result = await client.query(
    `SELECT CASE WHEN EXISTS (
    SELECT FROM clockgrove.undo_lines WHERE tenant_id=$1 AND world_id=$2 AND NOT branch)
    THEN $2=ANY(clockgrove.my_kept_worlds($1)) ELSE $3::boolean END AS allowed`,
    [scope.tenantId, scope.worldId, roles.includes("owner")],
  );
  return record(result.rows[0], "restore right").allowed === true;
}

// Only the affected member's question, as of the cut. Give it a branch-local
// answer token so neither a parent receipt nor another copy can answer it.
async function inheritedFatalQuestion(
  client: PostgreSqlClient,
  ...at: Parameters<typeof fatalScene>
) {
  const [state, player, head] = at;
  const { tenantId, worldId, timelineId } = state;
  const { rows } = await client.query(
    `SELECT parent_timeline_id, barrier_snapshot::text AS seen FROM clockgrove.fork_manifests
     WHERE tenant_id=$1 AND world_id=$2 AND branch_timeline_id=$3`,
    [tenantId, worldId, timelineId],
  );
  if (!rows.length) return;
  const cut = record(rows[0], "fatal question cut");
  const parent = decodeOpaqueId(cut.parent_timeline_id, "TimelineId");
  const source = fatalScene({ ...state, timelineId: parent }, player, head);
  const scene = fatalScene(...at);
  const question = await client.query(
    `SELECT 'fork-fatal:' || encode(sha256(convert_to($4 || command_id,'UTF8')),'hex') AS command_id,
            result #>> '{value,refusal,reason}' AS question
       FROM clockgrove.command_receipts
      WHERE tenant_id=$1 AND target_address->>'timelineId'=$2
        AND attribution->>'principalId'=clockgrove.runtime_principal_id()
        AND status='rejected' AND result #>> '{value,refusal,code}'='confirmation-required'
        AND result #>> '{value,refusal,fatalScene}'=$3
        AND pg_visible_in_snapshot(xmin::text::xid8,$5::pg_snapshot)
      ORDER BY committed_at DESC, command_id LIMIT 1`,
    [tenantId, parent, source, scene, cut.seen],
  );
  if (!question.rows.length) return;
  const row = record(question.rows[0], "inherited question");
  return { scene, command_id: text(row, "command_id"), question: text(row, "question") };
}

/** Only the most recent refusal for this principal and exact scene can be answered. */
export function fatalQuestionSql(scene: string) {
  return `SELECT command_id, result #>> '{value,refusal,reason}' AS question
 FROM clockgrove.command_receipts
 WHERE tenant_id=$1 AND result #>> '{value,refusal,fatalScene}'=${scene}
 AND attribution->>'principalId'=clockgrove.runtime_principal_id()
 AND status='rejected' AND result #>> '{value,refusal,code}'='confirmation-required'
 ORDER BY committed_at DESC, command_id LIMIT 1`;
}

/** A repeat look can answer the same question without issuing another act. */
export async function readFatalQuestion(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scene: string,
  at?: Parameters<typeof fatalScene>,
) {
  const row = await withClientTransaction(
    client,
    { authorization, begin: "BEGIN READ ONLY" },
    async () => {
      const { rows } = await client.query(fatalQuestionSql("$2"), [authorization.tenantId, scene]);
      if (rows.length) return rows[0];
      if (at && at[0].timelineId.startsWith("branch:"))
        return asWorldOwner(client, authorization, at[0], () =>
          inheritedFatalQuestion(client, ...at),
        );
      return undefined;
    },
  );
  return decodeFatalQuestion(row);
}

/** Shared by the live look snapshot and the standalone lineage read. */
export function decodeFatalQuestion(value: unknown) {
  if (value == null) return;
  const row = record(value, "fatal question");
  return {
    question: text(row, "question"),
    yes: { kind: "fatal" as const, confirm: text(row, "command_id") },
    no: "Leave the step unconfirmed.",
  };
}

/** A permanent departure needs the membership lock and revocation in the leave transaction. */
export function permanentDeparture(command: JournalExecuteRequest["command"]) {
  return (
    command.type === "visitor.leave" &&
    (command.payload as { permanent?: unknown } | null)?.permanent === true
  );
}
