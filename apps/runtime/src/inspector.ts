import {
  AuthorizationRefusedError,
  CanonicalNodeError,
  type CausalCommandView,
  type CausalEventView,
  type CausalInspectorPorts,
  type CausalScheduleView,
  causalEventView,
  causalScheduleView,
  clockRunsOnItsOwn,
  decodeCanonicalNode,
  FORK_AUTHOR_GRANT,
  InspectedCommandNotFoundError,
  InspectedEventNotFoundError,
  InspectedScheduleNotFoundError,
  InspectionIntegrityError,
  type InspectorEvidenceClass,
  inspectCommand,
  inspectEvent,
  inspectEventCommand,
  inspectSchedule,
  inspectScheduleCommand,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  JournalRouteNotFoundError,
  linksElsewhere,
  NO_PRIVACY_CEILING,
  placeSpeedPercent,
  type RuntimeAuthorizationContext,
  type RuntimeAuthorizationDenial,
  slowedSpells,
  slowestSpeedPercent,
  WORLD_GENESIS_CREATED,
} from "@clockgrove/application";
import {
  type CommandId,
  ContractDecodeError,
  type DeliveryReceipt,
  decodeBrowserScope,
  decodeCounterfactualWhy,
  decodeOpaqueId,
  decodePublicRoutineDraft,
  decodePublicVisitorReferee,
  decodePublicVisitorUse,
  type EventId,
  MAX_ID_OCTETS,
  type OpeningCause,
  type PrincipalId,
  type PublicCausalEntry,
  type PublicOrderStep,
  type PublicResourceCause,
  type PublicScheduledAction,
  type QueueEnvelope,
  RECORDED_WHY_EVIDENCE,
  type RecordedWhy,
  record,
  type SceneConnectionMetadata,
  type TimelineId,
} from "@clockgrove/contracts";
import {
  narrowTrustedExecutionContext,
  type TrustedExecutionContext,
} from "@clockgrove/contracts/trusted";
import {
  amountKind,
  countInWords,
  isBuiltInKind,
  type TradeMoves,
  type WorldBehaviorPolicy,
  type WorldEvent,
} from "@clockgrove/domain";
import {
  type InspectorAccess,
  type OwnerPlacementRow,
  type OwnerReplacementPlan,
  type PostgreSqlBranchTimelines,
  type PostgreSqlClient,
  PostgreSqlInspectorAudit,
  PostgreSqlJournalRangeSource,
  PostgreSqlObjectHistoryReader,
  PostgreSqlOwnerPlacements,
  PostgreSqlPersistenceTransactionPort,
  PostgreSqlRuntimeOperatorActions,
  PostgreSqlRuntimeStateReader,
  PostgreSqlWorldOwnerReader,
  type RuntimeOperatorAction,
  type RuntimeOperatorActionOutcome,
  type RuntimeOperatorActionTarget,
  type RuntimeStateRecord,
  readBranchCommandSchedules,
  readBranchInspectionSchedule,
  type WorldReactionBacklog,
  withClientTransaction,
} from "@clockgrove/persistence";
import { now } from "./clock.js";
import { type DatabaseDistance, databaseDistance } from "./database-distance.js";
import { isGuestPrincipal } from "./guest-shared.js";
import type { OwnerMailboxEntryKind, OwnerMailboxState } from "./mailbox.js";
import { openingCauses } from "./opening-causes.js";
import { ROUTE_NAME_PREFIX, ROUTE_VERSION } from "./routing.js";
import type { RuntimeInitializationDisposition, RuntimeLocalState, RuntimeScope } from "./types.js";
import {
  assertWorldCommandContext,
  PostgreSqlCommandOwner,
  worldAuthorization,
} from "./world-commands.js";

export type { RuntimeOperatorActionOutcome } from "@clockgrove/persistence";

/**
 * Reading a causal chain needs its own grant; `runtime:world-command` never implies it. It also
 * admits a decision's cognition chain (`/v1/runtime/decision-cognition`, issue 499), whose content
 * further needs `private_cognition`. The policy-bindings endpoint also needs this grant and
 * `private_cognition`; policy-binding-retire needs `runtime:actor-govern`. Inspection stays read-only and implies no action.
 */
export const INSPECT_GRANT = "runtime:world-inspect";
/** Public observation is independent of operator inspection and mutation. */
export const OBSERVE_GRANT = "runtime:world-observe";
/**
 * Runtime operator actions (publication repair, message replay) need their own grant (the maintainer
 * 2026-10-27, issue 852): `runtime:world-inspect` stays read-only and implies no action, and no other
 * grant implies this one. issue 815 reuses it for any later operator action.
 */
export const OPERATE_GRANT = "runtime:world-operate";

export interface CausalChainInput {
  readonly scope: RuntimeScope;
  readonly commandId: CommandId;
}

/** A command another names as cause or consequence; `elsewhere` when it is in another place. */
type LinkedCommandInput = CausalChainInput & { readonly elsewhere?: boolean };

/** Where a traversal starts: a command, one event, or one schedule row of the scope. */
export type CausalEntryInput = (
  | CausalChainInput
  | { readonly scope: RuntimeScope; readonly eventId: EventId }
  | { readonly scope: RuntimeScope; readonly scheduleId: string; readonly idempotencyKey: string }
) & {
  readonly includeResourceCauses?: true;
  readonly counterfactualPreviewTimelineId?: TimelineId;
};

export type CausalEntryView = (CausalCommandView | CausalEventView | CausalScheduleView) & {
  readonly opening?: readonly OpeningCause[];
};

/** The entry's audit identity: its command, event ID, or `[scheduleId, idempotencyKey]` (0033). */
export function entryIdentity(input: CausalEntryInput): string {
  return "commandId" in input
    ? input.commandId
    : "eventId" in input
      ? input.eventId
      : JSON.stringify([input.scheduleId, input.idempotencyKey]);
}

export interface RuntimeStateInput {
  readonly scope: RuntimeScope;
}

export type RuntimeActionInput = RuntimeOperatorActionTarget & { readonly scope: RuntimeScope };

// Matches the scheduled-action `inspector_accesses.entry_id` bound: an encoded identity over it,
// which JSON escaping can produce from two IDs within 1024 octets each, is refused before any row.
const MAX_ENTRY_ID_OCTETS = 2100;
const SCOPE_KEYS = ["schemaVersion", "tenantId", "worldId", "timelineId", "spaceId"] as const;
const OPERATOR_ACTIONS: readonly RuntimeOperatorAction[] = [
  "repair-publication",
  "replay-message",
  "reconcile-publication",
  "replace-owner",
];

/** A strict version-1 envelope of exactly the scope keys plus `extra`; IDs 1 to 1024 octets. */
function decodeScopedRequest(
  value: unknown,
  extra: readonly string[],
): { readonly scope: RuntimeScope; readonly input: Record<string, unknown> } {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new ContractDecodeError("request", "object required");
  const input = value as Record<string, unknown>;
  const keys = [...SCOPE_KEYS, ...extra];
  if (
    Object.keys(input).length !== keys.length ||
    !keys.every((key) => key in input) ||
    input.schemaVersion !== 1
  )
    throw new ContractDecodeError("request", "invalid envelope");
  const scope = decodeBrowserScope({
    tenantId: input.tenantId,
    worldId: input.worldId,
    timelineId: input.timelineId,
    spaceId: input.spaceId,
  });
  return { scope, input };
}

/** Bound operator IDs before auditing. Public traversals preserve journal IDs within the HTTP body budget. */
export function assertIdLengths(ids: readonly string[]): void {
  for (const id of ids)
    if (id === "" || new TextEncoder().encode(id).length > MAX_ID_OCTETS)
      throw new ContractDecodeError("request", "ID length out of range");
}

/**
 * Strict `{ schemaVersion: 1, tenantId, worldId, timelineId, spaceId }` plus exactly one entry:
 * `commandId`, `eventId`, or `scheduleId` with `idempotencyKey`.
 */
export function decodeCausalChainInput(value: unknown): CausalEntryInput {
  const keys =
    typeof value === "object" && value !== null && "eventId" in value
      ? ["eventId"]
      : typeof value === "object" && value !== null && "scheduleId" in value
        ? ["scheduleId", "idempotencyKey"]
        : ["commandId"];
  const { scope, input } = decodeScopedRequest(value, keys);
  if (keys[0] === "eventId") {
    const eventId = decodeOpaqueId(input.eventId, "EventId");
    assertIdLengths([...Object.values(scope), eventId]);
    return { scope, eventId };
  }
  if (keys[0] === "scheduleId") {
    const { scheduleId, idempotencyKey } = input;
    if (typeof scheduleId !== "string" || typeof idempotencyKey !== "string")
      throw new ContractDecodeError("request", "schedule identity required");
    assertIdLengths([...Object.values(scope), scheduleId, idempotencyKey]);
    const entry = { scope, scheduleId, idempotencyKey };
    if (new TextEncoder().encode(entryIdentity(entry)).length > MAX_ENTRY_ID_OCTETS)
      throw new ContractDecodeError("request", "ID length out of range");
    return entry;
  }
  const commandId = decodeOpaqueId(input.commandId, "CommandId");
  assertIdLengths([...Object.values(scope), commandId]);
  return { scope, commandId };
}

/** Strict `{ schemaVersion: 1, tenantId, worldId, timelineId, spaceId }`. */
export function decodeRuntimeStateInput(value: unknown): RuntimeStateInput {
  const { scope } = decodeScopedRequest(value, []);
  assertIdLengths(Object.values(scope));
  return { scope };
}

/**
 * Strict `{ schemaVersion: 1, tenantId, worldId, timelineId, spaceId, action, messageId }`, where
 * `action` is `repair-publication`, `replay-message` or `reconcile-publication` and `messageId` a
 * world-reactions message's semantic ID (its dispatch ID); or `action` is `replace-owner` and
 * `messageId` the route name of one of the world's owners, as the runtime state lists it.
 */
export function decodeRuntimeActionInput(value: unknown): RuntimeActionInput {
  const { scope, input } = decodeScopedRequest(value, ["action", "messageId"]);
  const action = OPERATOR_ACTIONS.find((candidate) => candidate === input.action);
  if (action === undefined) throw new ContractDecodeError("request.action", "unknown action");
  if (typeof input.messageId !== "string" || input.messageId.trim() !== input.messageId)
    throw new ContractDecodeError("request.messageId", "message ID required");
  assertIdLengths([...Object.values(scope), input.messageId]);
  return { scope, action, messageId: input.messageId };
}

type CommandEntry = { commandId: CommandId } | { eventId: EventId };
type HistoryCut = NonNullable<Awaited<ReturnType<PostgreSqlBranchTimelines["readHistoryCut"]>>>;

/** Resolve the original public event span. Only identities visible in the pinned prefix can be linked. */
async function commandAtCut(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  ports: CausalInspectorPorts,
  scope: RuntimeScope,
  entry: CommandEntry,
  cut?: HistoryCut,
  elsewhere = false,
): Promise<CausalCommandView> {
  const eventEntry = "eventId" in entry;
  try {
    return eventEntry
      ? (await inspectEventCommand(authorization, entry.eventId, ports, { scope })).command
      : await inspectCommand(authorization, entry.commandId, ports, { scope, elsewhere });
  } catch (error) {
    if (
      !cut ||
      !(
        error instanceof InspectedCommandNotFoundError ||
        error instanceof InspectedEventNotFoundError
      )
    )
      throw error;
    const reader = {
      ...authorization,
      privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
    };
    if (!authorization.privacyCeiling.allowedCategories.includes("public_scene")) throw error;
    const history = new PostgreSqlObjectHistoryReader(client, cut);
    const partition = { ...scope, partitionId: cut.partitionId };
    const commandId = await history.inheritedCommand(reader, partition, entry);
    if (!commandId) throw error;
    const view = await inspectCommand(reader, commandId, ports, {
      scope: { ...scope, timelineId: cut.parentTimelineId },
    });
    if (
      !view.events.length ||
      !view.events.every(
        (event) =>
          event.timelineId === cut.parentTimelineId &&
          event.partitionId === cut.partitionId &&
          event.privacyClass === "public_scene" &&
          event.partitionSequence <= cut.coveredPartitionSequence,
      ) ||
      (eventEntry && !view.events.some((event) => event.eventId === entry.eventId))
    )
      throw error;
    const visible = async (ids: readonly CommandId[]) => {
      const admitted: CommandId[] = [];
      for (const id of ids)
        if (await history.inheritedCommand(reader, partition, { commandId: id })) admitted.push(id);
      return admitted;
    };
    const schedules = [];
    const parents = new Set(await visible(view.links.parents));
    const children = new Set(await visible(view.links.children));
    for (const row of await readBranchCommandSchedules(client, cut, reader, scope, commandId)) {
      const endpoint: CommandId | undefined =
        row.scheduledBy === commandId ? row.completedBy : row.scheduledBy;
      if (endpoint && endpoint !== commandId) {
        if (!(await history.inheritedCommand(reader, partition, { commandId: endpoint }))) {
          try {
            const own = await inspectCommand(reader, endpoint, ports, { scope });
            if (!own.events.some((event) => event.partitionId === cut.partitionId)) continue;
          } catch (error) {
            if (error instanceof InspectedCommandNotFoundError) continue;
            throw error;
          }
        }
        (row.scheduledBy === commandId ? children : parents).add(endpoint);
      }
      schedules.push(row);
    }
    // Parent dispatches and schedule status change after the cut. A receipt's opaque result and
    // decision can also contain evidence outside physical scope. Original public envelopes remain intact.
    const {
      result: _result,
      authorityDecisionId: _authority,
      attribution: _attribution,
      causationId: _cause,
      ...receipt
    } = view.receipt;
    return {
      evidence: view.evidence,
      receipt,
      events: view.events,
      schedules,
      dispatches: [],
      ...(view.projection ? { projection: view.projection } : {}),
      ...(view.orderSteps && {
        orderSteps: view.orderSteps.filter(
          ({ partitionId, partitionSequence }) =>
            partitionId === cut.partitionId && partitionSequence <= cut.coveredPartitionSequence,
        ),
      }),
      links: {
        parents: [...parents],
        children: [...children],
      },
    };
  }
}

/**
 * One runtime connection: chain reads under the caller's authority and their audit rows. Each read
 * checks its own grant and ceiling, whatever its caller checked: no grant implies another,
 * and a refusal is audited before it is thrown.
 */
export class PostgreSqlCausalInspector {
  private readonly audit: PostgreSqlInspectorAudit;
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly branches?: Pick<PostgreSqlBranchTimelines, "readHistoryCut">,
  ) {
    this.audit = new PostgreSqlInspectorAudit(client);
  }

  /**
   * The operator causal-chain view from any entry, under `runtime:world-inspect` and an
   * `operator_evidence` ceiling. An entry outside the requested world, timeline and space answers
   * like an unknown ID.
   */
  async inspect(
    asked: CausalEntryInput,
    context: TrustedExecutionContext,
  ): Promise<CausalEntryView> {
    await this.authorize(asked, context, INSPECT_GRANT, "operator_evidence");
    const authorization = worldAuthorization(context);
    const input = await this.atPlace(asked, authorization);
    const read = this.auditedAs(asked);
    return read<CausalEntryView>(input, authorization, async (reader, ports, options) => {
      if ("eventId" in input && input.eventId.startsWith(`opening:${input.scope.worldId}:`)) {
        const birth = await openingCauses(this.client, reader, input.scope, input.eventId);
        if (birth)
          return {
            ...(await inspectCommand(reader, birth.commandId, ports, options)),
            opening: birth.opening,
          };
      }
      const view = await (async () => {
        const cut = await this.branches?.readHistoryCut(reader, input.scope);
        if (!cut || !this.branches) {
          if ("scheduleId" in input) return inspectSchedule(reader, input, ports, options);
          return "eventId" in input
            ? inspectEvent(reader, input.eventId, ports, options)
            : inspectCommand(reader, input.commandId, ports, options);
        }
        const loadLinked = async (id: CommandId) => {
          try {
            return await commandAtCut(
              this.client,
              reader,
              ports,
              input.scope,
              { commandId: id },
              cut,
            );
          } catch (error) {
            if (error instanceof InspectedCommandNotFoundError) return undefined;
            throw error;
          }
        };
        if ("scheduleId" in input) {
          const schedule = await readBranchInspectionSchedule(
            this.client,
            this.branches,
            reader,
            input.scope,
            input,
          );
          if (!schedule) throw new InspectedScheduleNotFoundError(input.scheduleId);
          return causalScheduleView(schedule, loadLinked);
        }
        const command = await commandAtCut(this.client, reader, ports, input.scope, input, cut);
        if ("commandId" in input) return command;
        const event = command.events.find((item) => item.eventId === input.eventId);
        if (!event) throw new InspectedEventNotFoundError(input.eventId);
        return causalEventView(event, command, loadLinked);
      })();
      const command = "receipt" in view ? view : view.entry === "event" ? view.command : undefined;
      if (!command) return view;
      if (command.events.some((e) => e.type === WORLD_GENESIS_CREATED)) {
        const birth = await openingCauses(this.client, reader, input.scope);
        if (birth && birth.commandId === command.receipt.commandId)
          return { ...view, opening: birth.opening };
      }
      if (!authorization.privacyCeiling.allowedCategories.includes("conversation")) return view;
      const receipts = await withClientTransaction(this.client, { authorization }, async () => {
        const rows = await this.client.query(
          `SELECT receipt,retry_count,last_retry_at FROM clockgrove.deliveries
         WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4
           AND ((request->'reason'->>'kind'='promise' AND request->'reason'->>'id'=$5)
             OR (request->'reason'->>'kind'='subscription' AND request->'reason'->>'id'=ANY($6::text[])))
         ORDER BY dedupe_key LIMIT $7`,
          [
            authorization.tenantId,
            input.scope.worldId,
            input.scope.timelineId,
            input.scope.spaceId,
            command.receipt.commandId,
            command.events.map((e) => e.eventId),
            64, // Match the activation journal page bound (postgres-activations.ts).
          ],
        );
        return (
          rows.rows as readonly {
            receipt: DeliveryReceipt;
            retry_count: number | string;
            last_retry_at: Date | string | null;
          }[]
        ).map((row) => ({
          ...(row.receipt as DeliveryReceipt),
          ...(Number(row.retry_count) === 0
            ? {}
            : {
                deduplication: {
                  disposition: "deduplicated" as const,
                  count: Number(row.retry_count),
                  lastEvaluatedAt: new Date(row.last_retry_at as string).toISOString(),
                },
              }),
        }));
      });
      if (receipts.length === 0) return view;
      const enriched = {
        ...command,
        evidence: { ...command.evidence, deliveries: "operational" as const },
        deliveries: receipts,
      };
      return "receipt" in view ? enriched : { ...view, command: enriched };
    });
  }

  /**
   * Public Why under `runtime:world-observe`, with an author's own recorded comparison only
   * when the request selects that preview and the source and preview are still authorized.
   * An event entry answers its command's Why; a scheduled action the Why of the command that
   * consumed it, else (pending) of the one that scheduled it. The steps of an order are told only
   * under the inspector's own authority: a player who observes the world learns of an order they gave
   * only from the word that reaches them.
   */
  async recordedWhy(
    input: CausalEntryInput,
    context: TrustedExecutionContext,
    // Character research can carry an operator's grants but writes conversation evidence.
    options?: { readonly includeOpening: true },
  ): Promise<RecordedWhy> {
    const { why, opening } = await this.whyEvidence(
      input,
      context,
      this.branches,
      options?.includeOpening === true,
    );
    if (opening) return { ...why, privacyClass: "operator_evidence", opening };
    const preview = input.counterfactualPreviewTimelineId;
    if (
      !preview ||
      !context.grants.some((grant) => grant === FORK_AUTHOR_GRANT) ||
      !context.grants.some((grant) => grant === INSPECT_GRANT) ||
      !context.privacyCeiling.allowedCategories.includes("private_cognition") ||
      !context.privacyCeiling.allowedCategories.includes("operator_evidence")
    )
      return why;
    const scope = input.scope;
    const comparison = await withClientTransaction(
      this.client,
      { authorization: worldAuthorization(context) },
      async () => {
        // The policy proposal records its evaluation in decision draft zero in the command transaction.
        const linked = await this.client.query(
          `SELECT d.document FROM clockgrove.decision_cognition_reads d
         JOIN clockgrove.timeline_partitions p USING (tenant_id,timeline_id,partition_id)
         WHERE (d.tenant_id,p.world_id,d.timeline_id,p.space_id,d.command_id,d.draft_index)
               = ($1,$2,$3,$4,$5,0)`,
          [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId, why.commandId],
        );
        const row = linked.rows[0] as { document: unknown } | undefined;
        const source = row
          ? (decodeCanonicalNode(row.document) as { evaluationId?: string })
          : undefined;
        const retained = await this.client.query(
          `SELECT 'clockgrove.routine-utility' AS evaluator, draft_index, selection, actual, hypothetical, actual_hash, hypothetical_hash
             FROM clockgrove.recorded_utility_comparison($1,$2,$3,$4,$5,$6,$7)
           UNION ALL
           SELECT 'bounded-compiled-policy', NULL, selection, actual, hypothetical, actual_hash, hypothetical_hash
             FROM clockgrove.recorded_policy_comparison($1,$2,$3,$4,$5,$6,$8) WHERE $8::text IS NOT NULL`,
          [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            scope.spaceId,
            context.worldMembershipId,
            preview,
            why.commandId,
            typeof source?.evaluationId === "string" ? source.evaluationId : null,
          ],
        );
        const summary = retained.rows[0] as
          | {
              evaluator: string;
              draft_index: number | null;
              selection: string;
              actual: string;
              hypothetical: string;
              actual_hash: string;
              hypothetical_hash: string;
            }
          | undefined;
        if (!summary) return undefined;
        return decodeCounterfactualWhy({
          previewTimelineId: preview,
          evaluator: summary.evaluator,
          ...(summary.draft_index === null ? {} : { draftIndex: summary.draft_index }),
          selection: summary.selection,
          actual: { label: "actual", outcome: summary.actual, resultHash: summary.actual_hash },
          hypothetical: {
            label: "hypothetical",
            outcome: summary.hypothetical,
            resultHash: summary.hypothetical_hash,
          },
        });
      },
    );
    return comparison
      ? { ...why, privacyClass: "private_cognition", counterfactual: comparison }
      : why;
  }

  /**
   * `recordedWhy`'s one audited access, also returning the entry command's events readable under
   * the narrowed `public_scene` ceiling: the moment a flashback replays (issue 273).
   */
  async flashbackEvidence(
    input: CausalEntryInput,
    context: TrustedExecutionContext,
    branches?: Pick<PostgreSqlBranchTimelines, "readHistoryCut">,
  ): Promise<{
    readonly why: Extract<RecordedWhy, { privacyClass: "public_scene" }>;
    readonly events: CausalCommandView["events"];
  }> {
    return this.whyEvidence(input, context, branches, false);
  }

  /**
   * A recorded Why names commands, decisions and schedules whoever perceived them. Guests and the
   * players of a private world get theirs from their own perceptions instead.
   */
  private async onlyPlays(scope: RuntimeScope, context: TrustedExecutionContext) {
    if (context.callerKind !== "person" || context.grants.some((grant) => grant === INSPECT_GRANT))
      return false;
    if (isGuestPrincipal(context.principalId)) return true;
    const { rows } = await withClientTransaction(
      this.client,
      { authorization: worldAuthorization(context) },
      () =>
        this.client.query("SELECT clockgrove.world_unattended($1,$2) IS NOT NULL AS private", [
          scope.tenantId,
          scope.worldId,
        ]),
    );
    return (rows[0] as { private: boolean }).private;
  }

  private async whyEvidence(
    asked: CausalEntryInput,
    context: TrustedExecutionContext,
    branches: Pick<PostgreSqlBranchTimelines, "readHistoryCut"> | undefined,
    includeOpening: boolean,
  ) {
    await this.authorize(asked, context, OBSERVE_GRANT);
    if (await this.onlyPlays(asked.scope, context)) {
      await this.deny(asked, context.principalId, undefined, context.correlationId);
      throw new AuthorizationRefusedError("players read why through what they perceived");
    }
    const operator =
      context.grants.some((grant) => grant === INSPECT_GRANT) &&
      context.privacyCeiling.allowedCategories.includes("operator_evidence");
    let opening: readonly OpeningCause[] | undefined;
    const narrowed = narrowTrustedExecutionContext(context, {
      ...context,
      privacyCeiling: {
        version: 1,
        allowedCategories: context.privacyCeiling.allowedCategories.includes("public_scene")
          ? ["public_scene"]
          : [],
      },
    });
    const authorization = worldAuthorization(narrowed);
    const input = await this.atPlace(asked, authorization);
    const read = this.auditedAs(asked);
    const cut = await branches?.readHistoryCut(authorization, input.scope);
    // Audit the requested branch. Inherited IDs must belong to the pinned public prefix, including
    // every linked command exposed by Why. Parent schedule rows are mutable after the fork.
    const load = (
      target: CausalChainInput | { scope: RuntimeScope; eventId: EventId },
      elsewhere = false,
    ) =>
      read(target, authorization, async (reader, ports) => {
        const inspect = (entry: CommandEntry) =>
          commandAtCut(this.client, reader, ports, target.scope, entry, cut, elsewhere);
        // Only the requested entry may resolve to an opening. Linked commands and
        // flashbacks stay on the public journal, even for an operator.
        if (!includeOpening || !operator || cut || target !== input) return inspect(target);
        const full = worldAuthorization(context);
        if ("eventId" in target && target.eventId.startsWith(`opening:${target.scope.worldId}:`)) {
          const birth = await openingCauses(this.client, full, target.scope, target.eventId);
          if (birth) {
            opening = birth.opening;
            return inspect({ commandId: birth.commandId });
          }
        }
        const view = await inspect(target);
        if (view.events.some((e) => e.type === WORLD_GENESIS_CREATED)) {
          const birth = await openingCauses(this.client, full, target.scope);
          if (birth && birth.commandId === view.receipt.commandId) opening = birth.opening;
        }
        return view;
      });
    const linked = ({ elsewhere, ...target }: LinkedCommandInput) => load(target, elsewhere);
    let command: CausalCommandView;
    let entry: PublicCausalEntry;
    if ("eventId" in input) {
      command = await load(input);
      entry = { kind: "event", eventId: input.eventId };
    } else if ("scheduleId" in input) {
      command = await read(input, authorization, async (reader, ports, options) => {
        if (!cut || !branches)
          return (await inspectScheduleCommand(reader, input, ports, options)).command;
        const schedule = await readBranchInspectionSchedule(
          this.client,
          branches,
          reader,
          input.scope,
          input,
        );
        if (!schedule) throw new InspectedScheduleNotFoundError(input.scheduleId);
        try {
          return await commandAtCut(
            this.client,
            reader,
            ports,
            input.scope,
            { commandId: schedule.completedBy ?? schedule.scheduledBy },
            cut,
          );
        } catch (error) {
          if (error instanceof InspectedCommandNotFoundError)
            throw new InspectedScheduleNotFoundError(input.scheduleId);
          throw error;
        }
      });
      entry = {
        kind: "scheduled-action",
        scheduleId: input.scheduleId,
        idempotencyKey: input.idempotencyKey,
      };
    } else {
      command = await load(input);
      entry = { kind: "command" };
    }
    const commandInput = { scope: input.scope, commandId: command.receipt.commandId };
    return {
      why: {
        ...(await publicRecordedWhy(
          commandInput,
          command,
          linked,
          input.includeResourceCauses === true,
          operator,
          async () =>
            (
              await new PostgreSqlCommandOwner(this.client).behavior(authorization, input.scope)
            ).policy,
        )),
        entry,
      },
      events: command.events,
      opening,
    };
  }

  /** Records a refused access under the requested tenant, whether or not the principal is a member. */
  deny(
    input: CausalEntryInput,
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

  private async authorize(
    input: CausalEntryInput,
    context: TrustedExecutionContext,
    grant: typeof INSPECT_GRANT | typeof OBSERVE_GRANT,
    category?: "operator_evidence",
  ): Promise<void> {
    try {
      assertWorldCommandContext(context, input.scope, grant);
      if (category !== undefined && !context.privacyCeiling.allowedCategories.includes(category))
        throw new AuthorizationRefusedError("inspection ceiling refused");
      // Schedule rows are the kernel state's class: a ceiling without it refuses the entry.
      if (
        "scheduleId" in input &&
        !context.privacyCeiling.allowedCategories.includes("public_scene")
      )
        throw new AuthorizationRefusedError("inspection ceiling refused");
    } catch (error) {
      await this.deny(input, context.principalId, undefined, context.correlationId);
      throw error;
    }
  }

  /** The entry in the space its place's record is kept under; the caller was checked for the one asked. */
  private async atPlace<Entry extends CausalEntryInput>(
    input: Entry,
    authorization: RuntimeAuthorizationContext,
  ): Promise<Entry> {
    const { scope } = input;
    const home = await new PostgreSqlWorldOwnerReader(this.client).home(authorization, scope);
    return home === undefined || home === scope.spaceId
      ? input
      : { ...input, scope: { ...scope, spaceId: home } };
  }

  /** `read`, with each access recorded in the room that was asked for. */
  private auditedAs({ scope: { spaceId } }: CausalEntryInput) {
    return <T>(...[input, authorization, run]: Parameters<typeof this.read<T>>) =>
      this.read<T>(input, authorization, run, spaceId);
  }

  /**
   * Admits the access under the rate limit, reads the chain from its entry with the application
   * inspector, then records the access before anything is returned. Linked reads inside an event or
   * schedule traversal are part of this one access.
   */
  private async read<T>(
    input: CausalEntryInput,
    authorization: RuntimeAuthorizationContext,
    run: (
      authorization: RuntimeAuthorizationContext,
      ports: CausalInspectorPorts,
      options: { readonly scope: RuntimeScope },
    ) => Promise<T>,
    spaceId = input.scope.spaceId,
  ): Promise<T> {
    await this.audit.admit(authorization);
    let reasonCode: InspectorAccess["reasonCode"] = "failed";
    try {
      const ports = {
        transactions: new PostgreSqlPersistenceTransactionPort(this.client),
        events: (reader: RuntimeAuthorizationContext) =>
          new JournalRangeReader(
            new PostgreSqlJournalRangeSource(this.client, reader, "whole"),
            JOURNAL_EVENT_REGISTRY,
          ),
      };
      const view = await run(authorization, ports, { scope: input.scope });
      reasonCode = "served";
      return view;
    } catch (error) {
      if (
        error instanceof InspectedCommandNotFoundError ||
        error instanceof InspectedEventNotFoundError ||
        error instanceof InspectedScheduleNotFoundError
      )
        reasonCode = "not-found";
      throw error;
    } finally {
      const asked = { ...input, scope: { ...input.scope, spaceId } };
      await this.audit.record(authorization, access(asked, "allow", reasonCode));
    }
  }
}

function access(
  input: CausalEntryInput,
  decision: InspectorAccess["decision"],
  reasonCode: InspectorAccess["reasonCode"],
): InspectorAccess {
  const { worldId, timelineId, spaceId } = input.scope;
  const place = { worldId, timelineId, spaceId, decision, reasonCode };
  return "commandId" in input
    ? { ...place, commandId: input.commandId }
    : {
        ...place,
        subject: "eventId" in input ? "event" : "scheduled-action",
        entryId: entryIdentity(input),
      };
}

/** A public look shows declared goods in the pack’s words without disclosing a private count. */
export function publicAmount(kind: string, quantity: number, policy?: WorldBehaviorPolicy) {
  if (isBuiltInKind(kind)) return { kind, quantity };
  const declared = policy && amountKind(policy, kind);
  return declared
    ? {
        kind,
        quantity: countInWords(quantity),
        unit: quantity === 1 ? declared.one : declared.many,
      }
    : null;
}

async function publicResourceCauses(
  view: CausalCommandView,
  readPolicy?: () => Promise<WorldBehaviorPolicy>,
): Promise<readonly PublicResourceCause[]> {
  const events = (view.events ?? []).flatMap((event) => {
    if (
      event.privacyClass !== "public_scene" ||
      typeof event.payload !== "object" ||
      event.payload === null ||
      !("kernelEvent" in event.payload)
    )
      return [];
    const kernel = decodeCanonicalNode(event.payload.kernelEvent);
    if (
      typeof kernel !== "object" ||
      kernel === null ||
      !("payload" in kernel) ||
      typeof kernel.payload !== "object" ||
      kernel.payload === null
    )
      return [];
    const payload = kernel.payload as Record<string, unknown>;
    if (event.type !== "trade.settled") return [{ type: event.type, event, kernel, payload }];
    // A settled trade holds each transfer it made.
    const { changes = [] } = (payload.moves ?? {}) as Partial<TradeMoves>;
    return changes.map(({ type, payload: moved }) => ({
      type,
      event,
      kernel,
      payload: moved as Record<string, unknown>,
    }));
  });
  const policy = events.some(
    ({ payload }) => typeof payload.kind === "string" && !isBuiltInKind(payload.kind),
  )
    ? await readPolicy?.()
    : undefined;
  return events.flatMap(({ type, event, kernel, payload }, index): PublicResourceCause[] => {
    let cause: PublicResourceCause["cause"];
    let kind: PublicResourceCause["kind"];
    let quantity: unknown;
    let objectId: unknown;
    if (type === "resource.weather-integrated") {
      cause = "rain";
      kind = "water";
      quantity = payload.collected;
      objectId = payload.objectId;
    } else if (type === "growth.stage-changed") {
      cause = "growth";
      kind = "food";
      quantity =
        typeof payload.yield === "object" && payload.yield !== null && "quantity" in payload.yield
          ? payload.yield.quantity
          : 0;
      objectId = payload.objectId;
    } else if (type === "resource.transferred") {
      cause = "transfer";
      kind = payload.kind as PublicResourceCause["kind"];
      quantity = payload.quantity;
      objectId = payload.toObjectId;
    } else if (type === "resource.boundary-exchanged") {
      cause = "boundary-exchange";
      kind = payload.kind as PublicResourceCause["kind"];
      quantity = payload.quantity;
      objectId = payload.objectId;
      if (
        typeof payload.boundaryId !== "string" ||
        typeof payload.boundaryName !== "string" ||
        typeof payload.actorId !== "string" ||
        (payload.direction !== "import" && payload.direction !== "export")
      )
        throw new InspectionIntegrityError(view.receipt.commandId, "events");
    } else if (type === "resource.purchase-granted" || type === "resource.purchase-refunded") {
      // An outside purchase or its refund; the purchase id and the player stay off the public Why.
      cause = type === "resource.purchase-granted" ? "purchase" : "refund";
      kind = payload.kind as PublicResourceCause["kind"];
      quantity = payload.quantity;
      objectId = payload.objectId;
    } else return [];
    if (quantity === 0 || quantity === undefined) return [];
    if (
      !Number.isSafeInteger(quantity) ||
      Number(quantity) < 1 ||
      typeof objectId !== "string" ||
      typeof kind !== "string"
    )
      throw new InspectionIntegrityError(view.receipt.commandId, "events");
    const amount = publicAmount(kind, Number(quantity), policy);
    if (!amount) return [];
    const prior = events[index - 1];
    const attribution = "attribution" in kernel ? kernel.attribution : undefined;
    const process =
      cause === "transfer" &&
      prior?.event.type === "process.command-attempted" &&
      prior.payload.refusal === null &&
      typeof prior.payload.processId === "string" &&
      typeof attribution === "object" &&
      attribution !== null &&
      "immediateCauseId" in attribution &&
      attribution.immediateCauseId === prior.payload.commandId
        ? prior.payload.processId
        : undefined;
    return [
      {
        eventId: event.eventId,
        simulationTime: event.simulationTime.toString(),
        cause,
        ...amount,
        objectId: decodeOpaqueId(objectId, "ObjectId"),
        ...(cause === "transfer"
          ? { fromObjectId: decodeOpaqueId(payload.fromObjectId, "ObjectId") }
          : {}),
        ...(process === undefined ? {} : { processId: process }),
        ...(cause === "boundary-exchange"
          ? {
              boundaryId: payload.boundaryId as string,
              boundaryName: payload.boundaryName as string,
              actorId: decodeOpaqueId(payload.actorId, "ObjectId"),
              direction: payload.direction as "import" | "export",
            }
          : {}),
      },
    ];
  });
}

/** Project an already authorized, receipt-owned trace using the same decoder for every reader. */
export function recordedWhyTraces(
  commandId: CommandId,
  retained: CausalCommandView["decisionTraces"],
): RecordedWhy["traces"] {
  if (retained === undefined) return { status: "redacted", drafts: [] };
  if (retained.status === "unavailable") return { status: "unavailable", drafts: [] };
  try {
    const decoded = decodeCanonicalNode(retained.drafts);
    if (!Array.isArray(decoded)) throw new InspectionIntegrityError(commandId, "traces");
    return { status: "available", drafts: decoded.map(decodePublicRoutineDraft) };
  } catch (error) {
    // Durable corruption is a server defect, never malformed observer input.
    if (error instanceof ContractDecodeError || error instanceof CanonicalNodeError)
      throw new InspectionIntegrityError(commandId, "traces");
    throw error;
  }
}

/** How far the order a command gave got: its giving, then each step that cites it. */
function publicOrderSteps(view: CausalCommandView): readonly PublicOrderStep[] {
  const given = view.events.find(({ type }) => type === "order.given");
  if (given === undefined) return [];
  return [given, ...(view.orderSteps ?? [])].map(({ eventId, payload }) => {
    const { kernelEvent } = payload as { readonly kernelEvent: unknown };
    const event = decodeCanonicalNode(kernelEvent) as Extract<
      WorldEvent,
      { type: `order.${string}` }
    >;
    const { objectId, spaceId } = event.payload;
    return {
      eventId,
      step: event.type.slice("order.".length) as PublicOrderStep["step"],
      objectId,
      spaceId,
      simulationTime: event.simulationTime.toString(),
      ...("result" in event.payload && { result: event.payload.result }),
      ...("cause" in event.payload && { cause: event.payload.cause }),
    };
  });
}

/** Closed public projection of an audited, retained command view, never of current world state. */
export async function publicRecordedWhy(
  input: CausalChainInput,
  view: CausalCommandView,
  inspectLinked: (input: LinkedCommandInput) => Promise<CausalCommandView>,
  includeResourceCauses = false,
  /** Whether the reader may follow the order the command gave. */
  includeOrderSteps = false,
  readPolicy?: () => Promise<WorldBehaviorPolicy>,
): Promise<Extract<RecordedWhy, { privacyClass: "public_scene" }>> {
  const traces = recordedWhyTraces(input.commandId, view.decisionTraces);
  const useEvent = view.events.find(
    (event) =>
      event.type === "visitor.use" &&
      event.privacyClass === "public_scene" &&
      "use" in (event.payload as object) &&
      // Pack phrases and operands stay on the visitor receipt, outside public Why.
      !("after" in (event.payload as object)) &&
      !("notice" in (event.payload as object)) &&
      !("damage" in (event.payload as object)) &&
      !("restoration" in (event.payload as object)),
  );
  const payload = useEvent?.payload as Record<string, unknown> | undefined;
  const visitorUse =
    useEvent &&
    decodePublicVisitorUse({
      eventId: useEvent.eventId,
      ...(payload?.confirmed === undefined ? {} : { confirmed: payload.confirmed }),
      use: payload?.use,
      toolId: payload?.toolId,
      targetId: payload?.targetId,
    });
  const refereeEvent = view.events.find(
    (event) => event.type === "visitor.referee" && event.privacyClass === "public_scene",
  );
  const visitorReferee =
    refereeEvent &&
    decodePublicVisitorReferee({
      ...record(record(refereeEvent.payload, "visitor.referee").outcome, "visitor.referee.outcome"),
      eventId: refereeEvent.eventId,
    });
  const links: {
    parents: RecordedWhy["links"]["parents"];
    children: RecordedWhy["links"]["children"];
  } = {
    parents: [],
    children: [],
  };
  // Declared causes can name foreign commands. Only expose identities readable in this scope.
  // Work is bounded by the immutable receipt's existing link set and existing inspector admission.
  // A character's own rule acts on one event it perceived, which its events name as their cause.
  const cause = view.events.find((event) => event.ruleFiringId && event.causationId)?.causationId;
  let perceivedCause: RecordedWhy["perceivedCause"];
  for (const direction of ["parents", "children"] as const) {
    const admitted = [];
    for (const commandId of view.links[direction]) {
      try {
        const linked = await inspectLinked({
          scope: input.scope,
          commandId,
          elsewhere: linksElsewhere(view, commandId),
        });
        admitted.push(commandId);
        const source =
          direction === "parents" &&
          linked.events.find(
            ({ eventId, privacyClass }) =>
              (eventId as string) === cause && privacyClass === "public_scene",
          );
        if (source) perceivedCause = { eventId: source.eventId, commandId };
      } catch (error) {
        if (!(error instanceof InspectedCommandNotFoundError)) throw error;
      }
    }
    links[direction] = admitted;
  }
  // A schedule row is shown only when each command it names is this one or an admitted link.
  const shown = new Set<string>([view.receipt.commandId, ...links.parents, ...links.children]);
  const schedules: PublicScheduledAction[] = view.schedules
    .filter(
      (row) =>
        shown.has(row.scheduledBy) && (row.completedBy === undefined || shown.has(row.completedBy)),
    )
    .map((row) => ({
      scheduleId: row.scheduleId,
      idempotencyKey: row.idempotencyKey,
      kind: row.kind,
      dueAt: row.dueAt.toString(),
      status: row.status,
      scheduledBy: row.scheduledBy,
      completedBy: row.completedBy ?? null,
    }));
  const orderSteps = includeOrderSteps ? publicOrderSteps(view) : [];
  const channel =
    view.receipt.attribution?.channel ??
    (view.receipt.target.timelineId !== input.scope.timelineId
      ? view.events[0]?.attribution.channel
      : undefined);
  return {
    version: 1,
    ...input.scope,
    privacyClass: "public_scene",
    evidence: RECORDED_WHY_EVIDENCE,
    grounding: {
      mode: "canonical",
      groundedRevision: BigInt(view.projection?.revision ?? "0"),
      citations: [
        ...view.events.map(({ eventId, privacyClass }) => ({
          kind: "journal_event" as const,
          eventId,
          privacyClass,
        })),
        // The giving, the first, is one of the command's own events.
        ...orderSteps.slice(1).map(({ eventId }) => ({
          kind: "journal_event" as const,
          eventId,
          privacyClass: "public_scene" as const,
        })),
      ],
      uncertainty:
        view.projection === undefined
          ? "unknown"
          : traces.status === "available"
            ? "none"
            : "unknown",
      sessionScope: { scope: input.scope, sessionId: null },
    },
    entry: { kind: "command" },
    commandId: view.receipt.commandId,
    actionId: view.receipt.actionId ?? null,
    receiptStatus: view.receipt.status,
    ...(channel === undefined ? {} : { channel }),
    traces,
    ...(visitorUse && { visitorUse }),
    ...(visitorReferee && { visitorReferee }),
    ...(orderSteps.length > 0 && { orderSteps }),
    ...(includeResourceCauses
      ? { resourceCauses: await publicResourceCauses(view, readPolicy) }
      : {}),
    schedules,
    links,
    ...(perceivedCause && { perceivedCause }),
    ...(view.takenBack && { takenBack: true as const }),
  };
}

/** A value read from PostgreSQL: journal truth at the read, superseded only by the journal itself. */
export interface CanonicalValue<T> {
  readonly evidence: Extract<InspectorEvidenceClass, "canonical">;
  readonly value: T;
}

/** A value the runtime or a provider held when observed (epoch ms); it may be stale already. */
export interface OperationalValue<T> {
  readonly evidence: Extract<InspectorEvidenceClass, "operational">;
  readonly observedAt: number;
  readonly mayBeStale: true;
  readonly value: T;
}

/**
 * What one `SpaceDO` incarnation holds about itself, in memory and local storage: never canonical
 * (Wave 3 plan §7.2), and gone with the incarnation. Times are epoch milliseconds.
 */
export interface OwnerRuntimeState {
  readonly observedAt: number;
  readonly connections?: readonly SceneConnectionMetadata[];
  readonly incarnation: {
    readonly runtimeInstanceId: string;
    readonly startedAt: number;
    /**
     * How this incarnation found its local storage, at its first initialization or clock-owner claim:
     * `rehydrated` (none: a new owner, a restart that lost storage, or a rename), `reconciled` (an
     * earlier incarnation's generation or placement) or `unchanged`. Null until it did either.
     */
    readonly initialization: {
      readonly disposition: RuntimeInitializationDisposition;
      readonly at: number;
    } | null;
  };
  /**
   * The hydration revision: the partition revision this incarnation's last committed world command,
   * resume, alarm or catch-up step returned, and when, to compare with the canonical
   * `placement.projectionRevision`. Each command hydrates the partition from PostgreSQL in its own
   * transaction, so a lower value means the partition has advanced since, not that a cache is stale.
   * Null before its first commit.
   */
  readonly hydration: { readonly revision: bigint; readonly at: number } | null;
  readonly alarm: {
    /** The owner generation this storage last claimed. */
    readonly generation: bigint | null;
    /** The native alarm's time, and the wall time it was mapped to with why (`planned`, `recovery`). */
    readonly scheduledAt: number | null;
    readonly mapped: { readonly at: number; readonly label: "planned" | "recovery" } | null;
  };
  readonly mailbox: {
    readonly depth: number;
    readonly oldestEntryAgeMs: number;
    readonly admission: OwnerMailboxState["admission"];
    readonly active: {
      readonly kind: OwnerMailboxEntryKind;
      readonly commandId: string | null;
      readonly enqueuedAt: number;
      readonly startedAt: number | null;
      readonly deadlineAt: number | null;
    } | null;
  };
}

/** The §14 runtime state of one scope that exists in Wave 3, each value labelled by evidence class. */
export interface RuntimeStateView {
  readonly schemaVersion: 1;
  readonly scope: RuntimeScope;
  /** Journal inspection (the causal chain) is the authority; nothing here supersedes it. */
  readonly authority: "journal";
  readonly placement: CanonicalValue<RuntimeStateRecord["placement"]>;
  readonly clock: CanonicalValue<{
    readonly policyVersion: bigint;
    readonly running: boolean;
    readonly simulationMillisecondsPerWallMillisecond: number;
    /** The place's own speed in percent of the world's clock, and the slowest its owner allows. */
    readonly placeSpeedPercent: number;
    readonly slowestSpeedPercent: number;
    /**
     * How often the place's time ran slower than the world's clock, for how many wall milliseconds in
     * all, and since when it does now, or null.
     */
    readonly slowed: ReturnType<typeof slowedSpells>;
    readonly simulationTime: bigint;
    readonly admittedHorizon: bigint;
    readonly ownerGeneration: bigint;
    readonly nextDeadline: bigint | null;
    readonly continuationOpen: boolean;
  }>;
  readonly catchUp: CanonicalValue<RuntimeStateRecord["catchUp"]>;
  readonly worldReactions: CanonicalValue<WorldReactionBacklog>;
  readonly runtime: OperationalValue<{
    readonly codeVersion: string;
    /** The runtime local-storage schema this code reads and writes (`RuntimeLocalState`). */
    readonly localSchemaVersion: RuntimeLocalState["schemaVersion"];
    readonly routeVersion: string;
    readonly routeNamePrefix: string;
  }>;
  readonly owner: OperationalValue<Omit<OwnerRuntimeState, "observedAt">>;
  /**
   * Where the timeline's owners run and how far each last found itself from the database (issue
   * 2072), farthest first, at most `OWNER_PLACEMENT_PAGE`. `distance` is `far` from
   * `NEAR_DATABASE_MS` up, and null for an owner not measured yet.
   */
  readonly owners: OperationalValue<
    readonly (OwnerPlacementRow & { readonly distance: DatabaseDistance | null })[]
  >;
  /** The native catch-up Workflow instance of the open operation, as the provider answered. */
  readonly catchUpWorkflow: OperationalValue<{
    readonly instanceId: string;
    readonly status: string;
  } | null>;
}

/** The runtime state the inspector reads from owners and providers, besides PostgreSQL. */
export interface RuntimeStatePorts {
  owner(scope: RuntimeScope, context: TrustedExecutionContext): Promise<OwnerRuntimeState>;
  /** The native status of the catch-up Workflow of `applicationRunId`; `unavailable` if unknown. */
  catchUpWorkflow(applicationRunId: string): Promise<{
    readonly instanceId: string;
    readonly status: string;
    readonly observedAt: number;
  }>;
}

/**
 * The runtime-state inspector: the causal-chain inspector's grant, `operator_evidence` ceiling,
 * scope check, rate limit and audit, with subject `runtime-state`. It reads PostgreSQL under the caller's authority (no write
 * but the audit row) and the space owner's own state, which no mailbox entry carries: reading it
 * touches no partition, so a full or stuck mailbox stays inspectable.
 */
export class PostgreSqlRuntimeStateInspector {
  private readonly audit: PostgreSqlInspectorAudit;
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly ports: RuntimeStatePorts,
    private readonly stateReader = new PostgreSqlRuntimeStateReader(client),
  ) {
    this.audit = new PostgreSqlInspectorAudit(client);
  }

  async inspect(
    input: RuntimeStateInput,
    context: TrustedExecutionContext,
  ): Promise<RuntimeStateView> {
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
    let reasonCode: InspectorAccess["reasonCode"] = "failed";
    try {
      const canonical = await this.stateReader.read(authorization, input.scope);
      const { observedAt, ...owner } = await this.ports.owner(input.scope, context);
      const placements = await new PostgreSqlOwnerPlacements(this.client).list(
        authorization,
        input.scope,
      );
      const workflow =
        canonical.catchUp === null
          ? undefined
          : await this.ports.catchUpWorkflow(canonical.catchUp.applicationRunId);
      const { policy, ...clock } = canonical.clock;
      reasonCode = "served";
      return {
        schemaVersion: 1,
        scope: input.scope,
        authority: "journal",
        placement: { evidence: "canonical", value: canonical.placement },
        clock: {
          evidence: "canonical",
          value: {
            policyVersion: policy.version,
            running: clockRunsOnItsOwn(policy),
            simulationMillisecondsPerWallMillisecond:
              policy.simulationMillisecondsPerWallMillisecond,
            placeSpeedPercent: placeSpeedPercent(policy),
            slowestSpeedPercent: slowestSpeedPercent(policy),
            slowed: slowedSpells(policy, BigInt(now())),
            ...clock,
          },
        },
        catchUp: { evidence: "canonical", value: canonical.catchUp },
        worldReactions: { evidence: "canonical", value: canonical.worldReactions },
        runtime: operational(now(), {
          codeVersion: context.codeVersion,
          localSchemaVersion: 1,
          routeVersion: ROUTE_VERSION,
          routeNamePrefix: ROUTE_NAME_PREFIX,
        }),
        owner: operational(observedAt, owner),
        owners: operational(
          now(),
          placements.map((placement) => ({
            ...placement,
            distance:
              placement.roundTripMs === null ? null : databaseDistance(placement.roundTripMs),
          })),
        ),
        catchUpWorkflow:
          workflow === undefined
            ? operational(now(), null)
            : operational(workflow.observedAt, {
                instanceId: workflow.instanceId,
                status: workflow.status,
              }),
      };
    } catch (error) {
      if (error instanceof JournalRouteNotFoundError) reasonCode = "not-found";
      throw error;
    } finally {
      await this.audit.record(authorization, stateAccess(input, "allow", reasonCode));
    }
  }

  deny(
    input: RuntimeStateInput,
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
      stateAccess(input, "deny", denial?.reasonCode ?? "authority-mismatch"),
    );
  }
}

function operational<T>(observedAt: number, value: T): OperationalValue<T> {
  return { evidence: "operational", observedAt, mayBeStale: true, value };
}

function stateAccess(
  input: RuntimeStateInput,
  decision: InspectorAccess["decision"],
  reasonCode: InspectorAccess["reasonCode"],
): InspectorAccess {
  const { worldId, timelineId, spaceId } = input.scope;
  return { subject: "runtime-state", worldId, timelineId, spaceId, decision, reasonCode };
}

/**
 * The runtime operator actions (2026-10-27) under `runtime:world-operate`. Each is
 * audited in `runtime_operator_actions` in the transaction that performs it; refusals are audited too.
 */
export class PostgreSqlRuntimeOperator {
  private readonly actions: PostgreSqlRuntimeOperatorActions;
  constructor(
    client: PostgreSqlClient,
    /** The world-reactions source Queue. */
    private readonly publish: (message: QueueEnvelope<unknown>) => Promise<void>,
    /**
     * The scheduled world-reactions reconciliation, restricted to one world: what the five-minute
     * cron would sweep for it. It throws when that world's sweep fails.
     */
    private readonly reconcileWorld: (
      world: Pick<RuntimeScope, "tenantId" | "worldId">,
    ) => Promise<void>,
    /** Measures an owner and a few new ones, and answers with the move to a nearer one. */
    private readonly planReplacement: (
      scope: RuntimeScope,
      context: TrustedExecutionContext,
      route: string,
    ) => Promise<OwnerReplacementPlan>,
  ) {
    this.actions = new PostgreSqlRuntimeOperatorActions(client);
  }

  async act(
    input: RuntimeActionInput,
    context: TrustedExecutionContext,
  ): Promise<RuntimeOperatorActionOutcome> {
    assertWorldCommandContext(context, input.scope, OPERATE_GRANT);
    const authorization = worldAuthorization(context);
    await this.actions.admit(authorization);
    if (input.action === "repair-publication") return this.actions.repair(authorization, input);
    if (input.action === "replay-message")
      return this.actions.replay(authorization, input, this.publish);
    if (input.action === "replace-owner")
      return this.actions.replace(authorization, input, () =>
        this.planReplacement(input.scope, context, input.messageId),
      );
    const { tenantId, worldId } = input.scope;
    return this.actions.reconcile(authorization, input, () =>
      this.reconcileWorld({ tenantId, worldId }),
    );
  }

  deny(
    input: RuntimeActionInput,
    principalId: PrincipalId,
    denial: RuntimeAuthorizationDenial | undefined,
    correlationId?: import("@clockgrove/contracts").CorrelationId,
  ): Promise<void> {
    return this.actions.deny(
      {
        tenantId: input.scope.tenantId,
        principalId,
        ...(correlationId === undefined ? {} : { correlationId }),
        privacyCeiling: NO_PRIVACY_CEILING,
      },
      input,
      denial?.reasonCode ?? "authority-mismatch",
    );
  }
}
