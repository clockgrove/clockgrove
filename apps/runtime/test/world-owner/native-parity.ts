import assert from "node:assert/strict";
import { createHash, type Hash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { decodeCanonicalNode } from "@clockgrove/application";
import {
  type CommandEnvelope,
  decodeConversationSession,
  decodeTalkReceipt,
} from "@clockgrove/contracts";
import {
  canonicalBytes,
  executeWorldKernel,
  ruleCommandPayload,
  sha256Hex,
  type WorldKernelInput,
  type WorldKernelOutcome,
} from "@clockgrove/kernel";
import {
  runScenario,
  type ScenarioKernelCallContext,
  type ScenarioKernelDriver,
} from "@clockgrove/simulator";
import { parseReference, scenarioReference } from "../../../../packages/simulator/cli/reference.js";
import { REPO_ROOT } from "../../../../packages/simulator/cli/repo.js";
import { decodeCanonicalBytes } from "../../../../packages/simulator/src/canonical-decode.js";
import foodPublic from "../../../../scripts/ci/food-public-command-reference.json" with {
  type: "json",
};
import { scenarioDocument } from "../journal-parity.js";
import { packDirectory } from "../world-fixture.js";
import {
  type NativeResponse,
  type NativeWorldOwner,
  withNativeWorldOwner,
} from "./native-harness.js";

/** Run every scenario parity world with the actual deployed consolidation Workflow and no model. */
export function withNativeParityOwner(
  operation: Parameters<typeof withNativeWorldOwner>[0],
  options: Parameters<typeof withNativeWorldOwner>[1] = {},
) {
  return withNativeWorldOwner(operation, { ...options, consolidation: true });
}

// Native-owner parity: a committed Wave 1 scenario's plans (main and each variant) run through the
// simulator's scenario engine. The driver uses the command endpoint for raw commands and a real
// actor conversation for Tell and Demonstrate. It sends each continuation chunk to the trusted owner RPC
// and every restart step to a replaced runtime
// that has lost its local storage. The engine still steps with the pure kernel; the native side is
// checked where it is authoritative: the final state hash PostgreSQL holds, against a pure run's.
// In rule parity the simulator advances its own state through its own firing commands, and the
// native owner executes its installed rules in the post-commit pass.
// Live decisions read the beliefs the owner's post-commit perception pass has recorded by their
// command's start (issue 498), and the pass may lag; the driver lets it settle after each command
// and continuation chunk, as the scenario engine settles cognition after each step. A run whose
// pure reference records beliefs is also checked on them: the stored `BeliefRevised` rows, and each
// routine decision's choice with the learned belief and memory refs it read, against the reference's.
// A run whose reference records relationships is checked on its stored `RelationshipRevised` rows
// (issue 542): the same relationship and revision IDs, in each edge's order, with the same values.

/** One run's result: coverage identity and counts, and the actual versus expected final hash. */
export interface NativeRunParity {
  readonly pack: string;
  readonly scenario: string;
  readonly run: string;
  readonly commands: number;
  readonly chunks: number;
  readonly retries: number;
  readonly restarts: number;
  readonly ms: number;
  readonly actual: string;
  readonly expected: string;
  /** The run's learned beliefs and decisions, native and golden; absent when the golden learns none. */
  readonly learned?: { readonly actual: string; readonly expected: string };
  /** The run's relationship revisions, native and golden; absent when the golden records none. */
  readonly relationships?: { readonly actual: string; readonly expected: string };
  /** Maintenance cuts with physical effects or a refusal, from the real workflow and pure model. */
  readonly consolidations?: { readonly actual: string; readonly expected: string };
  /** The native journal's firings and commands versus the committed rule-chain reference. */
  readonly firings?: { readonly actual: string; readonly expected: string };
}

/**
 * What only the acting character proposes, through its own conversation: the world command route
 * refuses these (`decodeWorldCommandInput`; a grower's answer to an offer, packages/domain/docs/trades.md).
 */
export const ACTOR_PROPOSALS: ReadonlySet<string> = new Set([
  "social.tell",
  "social.demonstrate",
  "trade.accept",
  "trade.withdraw",
]);

/** Submit an actor's own proposal through its real conversation and command capability. */
export async function actorProposal(
  owner: NativeWorldOwner,
  sessions: Map<string, string>,
  command: CommandEnvelope<string, unknown>,
  { retryAfterCatchUp = false } = {},
): Promise<NativeResponse> {
  const actor = command.attribution.effectiveActorId;
  const post = (path: string, fields: object) =>
    owner.request(path, { version: 1, ...owner.scope, ...fields });
  let sessionId = sessions.get(actor);
  if (sessionId === undefined) {
    await owner.sql(`
      UPDATE clockgrove.world_memberships
         SET grants = ARRAY(SELECT DISTINCT unnest(grants ||
               ARRAY['runtime:world-command', 'runtime:world-observe'])),
             privacy_ceiling = jsonb_set(privacy_ceiling, '{allowedCategories}',
               (SELECT jsonb_agg(DISTINCT category)
                  FROM jsonb_array_elements(privacy_ceiling->'allowedCategories' ||
                        '["conversation"]'::jsonb) AS categories(category)))
       WHERE principal_id = 'principal-runtime'
    `);
    const created = await post("/v1/runtime/conversations/create", { actorId: actor });
    sessionId = decodeConversationSession(created.body).sessionId;
    sessions.set(actor, sessionId);
  }
  const { schemaVersion: _version, ...fields } = command.payload as Rec;
  const talk = (messageId: string) =>
    post("/v1/runtime/talk", {
      sessionId,
      messageId,
      text: `fixture:use world.command ${JSON.stringify({ type: command.type, ...fields })}`,
    });
  let result = await talk(command.commandId);
  if (result.status !== 200) return result;
  let proposal = decodeTalkReceipt(result.body).command;
  // Like a direct live command, allow one re-read after autonomous catch-up. Reusing the
  // message ID would replay the refusal instead of perceiving the new revision.
  if (retryAfterCatchUp && proposal?.commandId === null && proposal.code === "revision_conflict") {
    result = await talk(`${command.commandId}:after-catch-up`);
    if (result.status !== 200) return result;
    proposal = decodeTalkReceipt(result.body).command;
  }
  if (proposal === undefined || proposal.commandId === null)
    throw new Error(
      `${command.type} never reached the native world validator: ${proposal?.code ?? "no proposal"}`,
    );
  return { status: proposal.status === "committed" ? 200 : 409, body: proposal };
}

export class NativeDriver implements ScenarioKernelDriver {
  commands = 0;
  chunks = 0;
  retries = 0;
  restarts = 0;
  readonly started = performance.now();
  ms = 0;
  private readonly answered = new Map<string, string>();
  private readonly actorSessions = new Map<string, string>();

  constructor(
    private readonly owner: NativeWorldOwner,
    private readonly ready: Promise<void>,
    private readonly rules: boolean,
    private readonly inspectBoundary?: () => Promise<void>,
  ) {}

  async call(
    input: WorldKernelInput,
    context?: ScenarioKernelCallContext,
  ): Promise<WorldKernelOutcome | undefined> {
    await this.ready;
    const call = input as unknown as {
      readonly input: { readonly command: CommandEnvelope<string, unknown> };
      readonly continuation?: unknown;
    };
    const { command } = call.input;
    const pure = executeWorldKernel(input);
    if (context?.ruleFiringId !== undefined) return pure;
    if (call.continuation !== undefined) {
      const resumed = await this.owner.request("/resume", {
        ...this.owner.scope,
        commandId: "native-parity-resume",
      });
      if (resumed.status !== 200 || JSON.stringify(resumed.body) === "null")
        throw new Error(`no continuation resumed for ${command.commandId}: ${resumed.status}`);
      await this.settle();
      await this.inspectBoundary?.();
      this.chunks += 1;
      return pure;
    }
    const response = ACTOR_PROPOSALS.has(command.type)
      ? await this.actorCommand(command)
      : await this.owner.submit(command);
    await this.settle();
    const answer = JSON.stringify([response.status, response.body]);
    const first = this.answered.get(command.commandId);
    if (first !== undefined) {
      // An exact retry: the owner answers from the stored receipt, as the Journal driver records it.
      if (answer !== first) throw new Error(`retry of ${command.commandId} answered differently`);
      this.retries += 1;
      return undefined;
    }
    this.answered.set(command.commandId, answer);
    if ((response.status === 200) !== pure.ok)
      throw new Error(
        `${command.commandId} (${command.type} ${stable(command.payload)} at ${stable(command.expected)}): native ${response.status} ${JSON.stringify(response.body)}, pure ok=${pure.ok}${this.rules ? `\nNative revision: ${await this.owner.sql("SELECT revision FROM clockgrove.partition_states")}\n${await nativeFirings(this.owner)}` : ""}`,
      );
    await this.inspectBoundary?.();
    this.commands += 1;
    return pure;
  }

  actorCommand(command: CommandEnvelope<string, unknown>): Promise<NativeResponse> {
    return actorProposal(this.owner, this.actorSessions, command);
  }

  /** Awaits native reactions before sending the next command. */
  async settle(): Promise<void> {
    const query = new URLSearchParams(this.owner.scope).toString();
    if (this.rules) {
      const rules = await this.owner.request(`/scene/rule-passes?${query}`, null);
      if (rules.status !== 200) throw new Error(`rule passes status ${rules.status}`);
    }
    const wait = this.owner.scriptedConsolidation ? "" : "&consolidation";
    const settled = await this.owner.request(`/scene/perception-passes?${query}${wait}`, null);
    if (settled.status !== 200) throw new Error(`perception passes status ${settled.status}`);
    // Discovery has finished inserting the cut's work. Wait for its durable outcome before the
    // next physical command reads learned cognition. A request never synthesizes a cadence hint.
    const scope = this.owner.scope;
    await this.owner.withSqlClient(async (client) => {
      const deadline = performance.now() + 30_000;
      for (;;) {
        const pending = await client.query(
          `SELECT consolidation_id FROM clockgrove.consolidation_jobs
            WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4
              AND state IN ('requested','manifested','decided') LIMIT 1`,
          [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId],
        );
        if (pending.rows.length === 0) return;
        if (performance.now() >= deadline)
          throw new Error(
            `consolidation failed to reach a terminal cut: ${JSON.stringify(pending.rows[0])}`,
          );
        await delay(20);
      }
    });
  }

  async restart(): Promise<void> {
    this.restarts += 1;
    await this.owner.replace(true);
  }
}

/** The committed partition's state hash, or a marker when a continuation is still open. */
async function finalHash(owner: NativeWorldOwner): Promise<string> {
  const partition = `${owner.world.birth.world.partitionId}:${owner.scope.spaceId}`;
  return owner.sql(
    `SELECT CASE WHEN continuation_command_id IS NULL THEN state_hash ELSE 'open-continuation' END
       FROM clockgrove.partition_states WHERE partition_id = '${partition}'`,
  );
}

type Rec = Record<string, unknown>;

/** JSON with sorted keys and integers as decimal text: a stored jsonb row and a decoded golden agree. */
const stable = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    typeof item === "bigint"
      ? item.toString()
      : typeof item === "object" && item !== null && !Array.isArray(item)
        ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
        : item,
  );

/** A learned belief as the golden and the store both hold it, without the run-specific provenance. */
const beliefLine = (belief: Rec) =>
  [
    belief.beliefId,
    belief.revision,
    stable(belief.proposition),
    belief.confidence,
    belief.status,
    belief.evidence,
    belief.simulationTime,
  ].join(" ");

/**
 * A routine decision's actor, time, choice, the learned refs it read, then its tier, the perceptions
 * it read and its random draws. Perception refs (`perceived:<objectId>@<time>`) and draws (stream,
 * algorithm, index, raw value) are host-independent and compared exactly. An episode's ID derives
 * from its source event's ID, which the journal assigns differently from the scenario engine, so a
 * learned episode ref is compared by its owner actor, source event type and simulation time. A trace
 * lists its refs sorted by ID, so the named refs are sorted again. The line starts
 * `<actor> <time> <choice> beliefs=`: journeys assert on that prefix.
 */
const decisionLine = (decision: Rec, episodes: ReadonlyMap<string, string>, candidates: boolean) =>
  [
    decision.objectId,
    decision.simulationTime,
    stable(decision.selectedAction),
    `beliefs=${(decision.beliefRefs as string[]).join(",")}`,
    `memories=${(decision.memoryRefs as string[])
      .map((ref) =>
        ref.startsWith("learned:episode:")
          ? `learned:${episodes.get(ref.slice("learned:".length)) ?? ref}`
          : ref,
      )
      .sort()
      .join(",")}`,
    `tier=${decision.selectionTier}`,
    `perceptions=${(decision.perceptionRefs as string[]).join(",")}`,
    `draws=${stable(decision.randomDraws)}`,
    ...(candidates ? [`candidates=${stable(decision.candidates)}`] : []),
  ].join(" ");

/**
 * A relationship revision as the golden and the store both hold it: its own and its edge's IDs and
 * every value. Its evidence's perception and source event IDs derive from journal event IDs, which
 * the journal assigns differently from the scenario engine, so the evidence is compared by its kind
 * (its time is the revision's).
 */
const relationshipLine = (revision: Rec) =>
  [
    revision.eventId,
    revision.relationshipId,
    revision.revision,
    revision.previousRevisionId,
    revision.fromActorId,
    revision.toActorId,
    revision.type,
    revision.magnitude,
    revision.cause,
    (revision.evidence as Rec | null)?.kind ?? "-",
    revision.reinforcedAt,
    revision.simulationTime,
  ].join(" ");

/** One constant-size fingerprint per directed edge, independent of recording batch sizes. */
class RelationshipRevisions {
  count = 0;
  private readonly edges = new Map<string, { count: number; hash: Hash }>();

  add(revision: Rec): void {
    const id = String(revision.relationshipId);
    const edge = this.edges.get(id) ?? { count: 0, hash: createHash("sha256") };
    if (Number(revision.revision) !== edge.count + 1)
      throw new Error(`out-of-order relationship revision ${id}:${revision.revision}`);
    edge.hash.update(JSON.stringify(relationshipLine(revision))).update("\n");
    edge.count++;
    this.edges.set(id, edge);
    this.count++;
  }

  summary(): string {
    return [...this.edges.keys()]
      .sort()
      .map((id) => {
        const edge = this.edges.get(id)!;
        return `${id} ${edge.count} ${edge.hash.copy().digest("hex")}`;
      })
      .join("\n");
  }
}

/** The native owner is settled during this read. Page the stored revisions in each edge's order. */
async function nativeRelationships(owner: NativeWorldOwner): Promise<string> {
  const result = new RelationshipRevisions();
  const pageSize = 512;
  for (;;) {
    const page = JSON.parse(
      await owner.sql(
        `SELECT coalesce(json_agg(row ORDER BY id, rev), '[]') FROM (
         SELECT payload || jsonb_build_object('eventId', event_id) AS row,
                payload->>'relationshipId' AS id, (payload->>'revision')::integer AS rev
           FROM clockgrove.cognitive_events WHERE event_type = 'RelationshipRevised'
          ORDER BY id, rev LIMIT ${pageSize} OFFSET ${result.count}) page`,
      ),
    ) as Rec[];
    for (const revision of page) result.add(revision);
    if (page.length < pageSize) return result.summary();
  }
}

/** Each episode's ID, mapped to its source event type and simulation time. */
const episodeNames = (episodes: readonly Rec[]) =>
  new Map(
    episodes.map((episode) => [
      String(episode.episodeId),
      `episode(${(episode.provenance as Rec).ownerActorId}:${episode.sourceEventType}@${episode.simulationTime})`,
    ]),
  );

/** Routine decisions: the traces that selected an action. */
const routine = (traces: readonly { decision?: Rec }[]) =>
  traces
    .map(({ decision }) => decision)
    .filter((decision): decision is Rec => decision?.selectedAction !== undefined);

/** A reference run's record list; a summarised list carries no records to compare. */
function records(list: unknown, path: string): Rec[] {
  if (!Array.isArray(list)) throw new Error(`the pure reference's ${path} is not a record list`);
  return list as Rec[];
}

/** Each engine assigns its own command and event IDs. Compare effects as a multiset. */
function ruleLines(firings: readonly Rec[]): string {
  return firings.map(stable).sort().join("\n");
}

function referenceFirings(run: Rec): string {
  return ruleLines(
    records((run.rules as Rec).firings, "rules.firings").map((firing) => {
      const intent = firing.intent as {
        readonly commandType: string;
        readonly commandVersion: number;
        readonly payload?: Rec;
      };
      return {
        ruleId: firing.ruleId,
        version: firing.ruleVersion,
        at: (firing.trigger as Rec).firedAt,
        kind: (firing.trigger as Rec).kind,
        depth: firing.depth,
        disposition: firing.disposition,
        reason: firing.reason ?? firing.code ?? null,
        commandType: intent.commandType,
        commandVersion: intent.commandVersion,
        command:
          intent.payload === undefined
            ? null
            : {
                type: intent.commandType,
                payload: ruleCommandPayload({ ...intent, payload: intent.payload }),
              },
        receipt:
          firing.disposition === "refused"
            ? "rejected"
            : firing.commandId === null
              ? null
              : "committed",
        eventCount: firing.events ?? 0,
        linked: true,
      };
    }),
  );
}

async function nativeFirings(owner: NativeWorldOwner): Promise<string> {
  const firings = JSON.parse(
    await owner.sql(`
    SELECT coalesce(json_agg(jsonb_build_object(
      'ruleId', f.rule_id, 'version', f.rule_version, 'at', f.simulation_time::text,
      'kind', f.trigger->>'kind', 'depth', f.depth, 'disposition', f.disposition,
      'reason', f.reason, 'commandType', f.intent->'commandType',
      'commandVersion', f.intent->'commandVersion',
      'command', convert_from(r.command_bytes, 'UTF8')::jsonb, 'receipt', r.status,
      'eventCount', coalesce(cardinality(r.canonical_event_ids), 0),
      'linked', origin.status = 'committed' AND f.principal_id = 'system:world:' || f.world_id
        AND (f.command_id IS NULL OR (
          f.command_id = 'trusted:rule:' || substring(f.firing_id from 13)
          AND r.attribution->>'immediateCauseId' = f.trigger_command_id
          AND r.attribution->>'effectiveActorId' = 'clockgrove:rule'
          AND cardinality(r.canonical_event_ids) = (
            SELECT count(*) FROM clockgrove.events e
             WHERE e.tenant_id = f.tenant_id AND e.command_id = f.command_id
               AND e.event_id = ANY(r.canonical_event_ids)
               AND convert_from(e.event_bytes, 'UTF8')::jsonb->>'ruleFiringId' = f.firing_id
          )
        ))
    )), '[]') FROM clockgrove.rule_firings f
      JOIN clockgrove.command_receipts origin
        ON origin.tenant_id = f.tenant_id AND origin.command_id = f.trigger_command_id
      LEFT JOIN clockgrove.command_receipts r
        ON r.tenant_id = f.tenant_id AND r.command_id = f.command_id
  `),
  ) as Rec[];
  return ruleLines(
    firings.map(({ command, ...firing }) => {
      const stored =
        command === null ? null : (decodeCanonicalNode((command as unknown[])[1]) as Rec);
      return {
        ...firing,
        command: stored === null ? null : { type: stored.type, payload: stored.payload },
      };
    }),
  );
}

/** Independent belief revisions at one simulation time can commit in either order. Preserve the
 * complete observed sequence within each belief, including the order of its same-time revisions. */
function beliefHistory(beliefs: readonly Rec[]): string[] {
  const byId = Map.groupBy(beliefs, (belief) => String(belief.beliefId));
  return [...byId.keys()].sort().flatMap((id) => byId.get(id)!.map(beliefLine));
}

/** A reference run's beliefs and decisions; undefined when the run records no belief. */
function referenceLearned(
  run: Rec | undefined,
  candidates: boolean,
  includeEmpty = false,
): string | undefined {
  const cognition = run?.cognition as Rec | undefined;
  const listed = (cognition?.beliefs ?? []) as Rec;
  const count = Array.isArray(listed) ? listed.length : Number(listed.count);
  if (run === undefined || (count === 0 && !includeEmpty)) return undefined;
  const beliefs = records(listed, "cognition.beliefs");
  const episodes = episodeNames(records(cognition?.episodes ?? [], "cognition.episodes"));
  return [
    ...beliefHistory(beliefs),
    ...routine(records(run.decisions, "decisions") as { decision?: Rec }[]).map((decision) =>
      decisionLine(decision, episodes, candidates),
    ),
  ].join("\n");
}

/** The stored revisions, in each belief's order, then the receipts' decision traces in commit order. */
async function nativeLearned(
  owner: NativeWorldOwner,
  candidates: boolean,
  onDecisions: (decisions: readonly Rec[]) => void,
): Promise<string> {
  const rows = (type: string, order: string) =>
    owner
      .sql(
        `SELECT coalesce(json_agg(payload ORDER BY ${order}), '[]') FROM clockgrove.cognitive_events
          WHERE event_type = '${type}' AND schema_version = 2`,
      )
      .then((json) => JSON.parse(json) as Rec[]);
  const beliefs = await rows(
    "BeliefRevised",
    "simulation_time, payload->>'beliefId', (payload->>'revision')::int",
  );
  const episodes = episodeNames(await rows("EpisodeRecorded", "simulation_time, event_id"));
  const receipts = JSON.parse(
    await owner.sql(
      `SELECT coalesce(json_agg(result->'projectionDelta'->'decisionTraces'->'drafts' ORDER BY committed_at, command_id), '[]')
         FROM clockgrove.command_receipts
        WHERE status = 'committed' AND result->'projectionDelta'->'decisionTraces' ? 'drafts'`,
    ),
  ) as unknown[];
  const decisions = routine(
    receipts.flatMap((drafts) => decodeCanonicalNode(drafts) as { decision?: Rec }[]),
  );
  onDecisions(decisions);
  return [
    ...beliefHistory(beliefs),
    ...decisions.map((decision) => decisionLine(decision, episodes, candidates)),
  ].join("\n");
}

/** Compare effects across the two independently allocated journals by job, stage and effect count.
 * Within the native journal, the receipt and the durable job must name the exact same event IDs. */
async function nativeConsolidations(owner: NativeWorldOwner): Promise<string> {
  const rows = await owner.withSqlClient(async (client) =>
    client.query(
      `SELECT job.consolidation_id AS id, job.state, job.reason,
            job.manifest->>'modelVersion' = 'none' AND job.summary IS NULL
              AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(job.decisions) d
                WHERE NOT (d @> '{"model":"none","cause":"no-decision-model","costMicrousd":null,"latencyMs":null}'))
              AS no_model,
            jsonb_array_length(job.manifest->'items') AS item_count,
            CASE WHEN jsonb_array_length(job.manifest->'items') = 0 THEN
              job.command_id = 'trusted:consolidation:' || job.consolidation_id
              AND job.decisions = '[]'::jsonb AND NOT EXISTS (
              SELECT 1 FROM clockgrove.cognitive_events event
              WHERE event.tenant_id=job.tenant_id AND event.world_id=job.world_id
                AND event.timeline_id=job.timeline_id
                AND (event.command_id=job.command_id OR event.event_id=job.consolidation_id)
            ) END AS empty_command,
            receipt.payload->'provenance'->>'modelVersion' AS receipt_model,
            receipt.payload->'committedEventIds' = job.committed_event_ids AND
              NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(job.committed_event_ids) AS expected(id)
                 WHERE NOT EXISTS (SELECT 1 FROM clockgrove.cognitive_events event
                   WHERE event.tenant_id=job.tenant_id AND event.world_id=job.world_id
                     AND event.timeline_id=job.timeline_id AND event.actor_id=job.actor_id
                     AND event.command_id=job.command_id AND event.event_id=expected.id)) AS receipt_matches,
            jsonb_array_length(job.committed_event_ids) AS count
       FROM clockgrove.consolidation_jobs job LEFT JOIN clockgrove.cognitive_events receipt
         ON receipt.tenant_id=job.tenant_id AND receipt.world_id=job.world_id
        AND receipt.timeline_id=job.timeline_id AND receipt.actor_id=job.actor_id
        AND receipt.command_id=job.command_id AND receipt.event_id=job.consolidation_id
        AND receipt.event_type='ConsolidationRecorded'
      WHERE job.tenant_id=$1 AND job.world_id=$2 AND job.timeline_id=$3 AND job.space_id=$4
      ORDER BY job.consolidation_id`,
      [owner.scope.tenantId, owner.scope.worldId, owner.scope.timelineId, owner.scope.spaceId],
    ),
  );
  return (rows.rows as Rec[])
    .flatMap((row) => {
      if (row.state !== "committed") return [`${row.id} ${row.reason ?? row.state}`];
      // An empty frozen manifest commits the job alone. Any nonempty manifest still needs its
      // authenticated receipt, including a job whose proposals produced zero effects.
      if (row.no_model !== true) throw new Error(`unexpected model accounting: ${row.id}`);
      if (row.item_count === 0) {
        if (row.count !== 0 || row.empty_command !== true)
          throw new Error(`invalid empty no-model consolidation: ${row.id}`);
        return [];
      }
      if (row.receipt_model !== "none" || row.receipt_matches !== true)
        throw new Error(`invalid no-model consolidation receipt: ${row.id}`);
      return row.count === 0 ? [] : [`${row.id} committed ${row.count}`];
    })
    .join("\n");
}

function referenceConsolidations(run: Rec | undefined): string {
  const cognition = run?.cognition as Rec | undefined;
  return records(cognition?.consolidations ?? [], "cognition.consolidations")
    .map((row) =>
      row.refusal === undefined
        ? `${row.consolidationId} committed ${(row.committedEventIds as unknown[]).length}`
        : `${row.consolidationId} ${row.refusal}`,
    )
    .sort()
    .join("\n");
}

/** All plans except the food contract must retain their authored physical and decision evidence. */
function publicCommandLearned(authored: Rec, perCommand: Rec, plan: string): string {
  const cuts = (run: Rec) =>
    records(run.commands, "commands").map(({ step, role, commandId, payload, partCommands }) => [
      step,
      role,
      commandId,
      payload,
      partCommands,
    ]);
  const physical = (run: Rec) =>
    records(run.events, "events")
      .map(({ type, simulationTime, payload }) => stable([type, simulationTime, payload]))
      .join("\n");
  const choices = (run: Rec) =>
    routine(records(run.decisions, "decisions"))
      .map(({ objectId, simulationTime, selectedAction }) =>
        stable([objectId, simulationTime, selectedAction]),
      )
      .join("\n");
  const beliefs = (run: Rec) =>
    beliefHistory(records((run.cognition as Rec).beliefs, "beliefs")).join("\n");
  if (
    stable(cuts(authored)) !== stable(cuts(perCommand)) ||
    authored.finalStateHash !== perCommand.finalStateHash ||
    physical(authored) !== physical(perCommand) ||
    choices(authored) !== choices(perCommand) ||
    beliefs(authored) !== beliefs(perCommand)
  )
    throw new Error(
      `public-command replay changed physical events, state, beliefs or choices of ${plan}`,
    );
  const learned = referenceLearned(perCommand, true);
  if (learned === undefined)
    throw new Error(`no learned evidence in public-command replay of ${plan}`);
  return learned;
}

/** The document with only `plan` to run: another plan than main leaves main without a step. */
function onlyPlan(document: Rec, plan: string | undefined): Rec {
  if (plan === undefined) return document;
  const { variants, equivalences: _equivalences, ...rest } = document;
  const chosen = records(variants ?? [], "variants").filter(({ name }) => name === plan);
  if (plan === "main") return { ...rest, assertions: [] };
  if (chosen.length !== 1) throw new Error(`no plan ${plan}`);
  return { ...rest, assertions: [], steps: [], variants: chosen };
}

/**
 * Runs every plan of `worlds/<pack>/<directory>/<scenario>` through the native owner and checks
 * each against the pure kernel's run of the same document.
 */
export async function nativeScenarioParity(
  owner: NativeWorldOwner,
  scenario: string,
  {
    directory = "scenarios",
    plan,
    rules = false,
    publicCommandReads,
    onRoutineDecisions,
    referenceFile,
    inspectRun,
    inspectBoundary,
    sourceDocument,
    compareDecisionsWithoutBeliefs = false,
  }: {
    readonly directory?: "scenarios" | "long-runs";
    /** Runs and reports only this plan, without the assertions, which may compare plans. */
    readonly plan?: string;
    readonly rules?: boolean;
    /** Plans whose public rule-split advances independently reread learned cognition. */
    readonly publicCommandReads?: readonly string[];
    /** Called on each plan's committed native receipts before its world is reset. */
    readonly onRoutineDecisions?: (run: string, decisions: readonly Rec[], reference: Rec) => void;
    readonly referenceFile?: string;
    readonly sourceDocument?: unknown;
    readonly compareDecisionsWithoutBeliefs?: boolean;
    readonly inspectRun?: (run: string) => Promise<void>;
    /** Observe each committed command or continuation, after native reactions settle. */
    readonly inspectBoundary?: () => Promise<void>;
  } = {},
): Promise<NativeRunParity[]> {
  const pack = owner.packName;
  const recorded =
    sourceDocument ??
    (
      await scenarioDocument(
        join(REPO_ROOT, "worlds", packDirectory(pack), directory, `${scenario}.json`),
      )
    ).document;
  // A native world learns under its own belief policy (issue 498: `beliefPolicyOf`, learning is
  // opt-out per world), and a document's `learning: "off"` has no native counterpart. The pure side
  // therefore runs such a document (the Wave 1 long runs, which opt out for their small-step-vs-
  // aggregate equivalence, not checked here) under the world's policy too, so both sides learn alike.
  const { learning: declaredLearning, ...learning } = onlyPlan(recorded as Rec, plan);
  const document: Rec = rules ? learning : { ...learning, rules: "off" };
  const publicFood = rules && `${pack}/${scenario}:main` === foodPublic.run;
  if (publicFood && records(document.variants ?? [], "variants").length)
    throw new Error("the public food contract covers main only");
  const boundary = publicFood ? "public-command" : "authored";
  const { reference, learningRuns, relationships } = await pureReference(owner, document, boundary);
  // Rule and public-command proofs need the individual firings and advance part transcripts.
  const referenceDocument =
    document.recording === "summarised" && (rules || publicCommandReads !== undefined)
      ? { ...document, recording: "full" }
      : document;
  const detailed =
    referenceDocument === document
      ? reference
      : (await pureReference(owner, referenceDocument)).reference;
  const golden = rules
    ? parseReference(
        await readFile(
          referenceFile ??
            join(REPO_ROOT, "worlds", packDirectory(pack), "goldens", `${scenario}.json`),
        ),
      )
    : undefined;
  if (golden === null) throw new Error(`the ${scenario} rule golden is not a scenario reference`);
  const pureRules = rules ? scenarioReference(canonicalBytes(reference)).runs : [];
  const pure = new Map(
    (reference.runs as Rec[]).map((run) => [String(run.name), String(run.finalStateHash)]),
  );
  const pureRecorded = new Map((detailed.runs as Rec[]).map((run) => [String(run.name), run]));
  const candidates = publicFood || publicCommandReads !== undefined;
  const publicLearned = new Map<string, string>();
  if (publicCommandReads?.length) {
    // The authored and native runs exercise the complete document. This separate public-command
    // oracle reads only the requested run transcripts, never bundle assertions or equivalences.
    // Each variant starts at genesis, so it does not need main's commands (e.g. cedar-growth).
    const publicDocument = publicCommandReads.includes("main")
      ? referenceDocument
      : { ...referenceDocument, steps: [] };
    const replay = await pureReference(owner, publicDocument, "public-command");
    for (const plan of publicCommandReads) {
      const commandRun = records(replay.reference.runs, "public runs").find((r) => r.name === plan);
      const authored = pureRecorded.get(plan);
      if (!authored || !commandRun) throw new Error(`missing public-command plan: ${plan}`);
      publicLearned.set(plan, publicCommandLearned(authored, commandRun, plan));
    }
  }
  const expectedLearned = new Map<string, string>();
  for (const [run, recorded] of pureRecorded) {
    const expected =
      publicLearned.get(run) ??
      referenceLearned(
        learningRuns.get(run) ?? recorded,
        candidates,
        compareDecisionsWithoutBeliefs,
      );
    if (expected !== undefined) expectedLearned.set(run, expected);
  }
  const learned = new Map<string, string>();
  const consolidations = new Map<string, string>();
  const related = new Map<string, string>();
  const fired = new Map<string, string>();
  const drivers = new Map<string, NativeDriver>();
  const actual = new Map<string, string>();
  const record = async (run: string) => {
    actual.set(run, await finalHash(owner));
    // A belief-free soak can have months of receipts but no learning comparison.
    if (expectedLearned.has(run) || onRoutineDecisions)
      learned.set(
        run,
        await nativeLearned(owner, candidates, (decisions) =>
          onRoutineDecisions?.(run, decisions, pureRecorded.get(run)!),
        ),
      );
    consolidations.set(run, await nativeConsolidations(owner));
    related.set(run, await nativeRelationships(owner));
    if (rules) fired.set(run, await nativeFirings(owner));
    await inspectRun?.(run);
    drivers.get(run)!.ms = performance.now() - drivers.get(run)!.started;
  };
  // Each run starts from the provisioned world: genesis fixes the command and event IDs.
  await owner.reset();
  let chain = Promise.resolve();
  let last: string | undefined;
  const ran = await runScenario(
    { artifact: owner.world.artifact, source: owner.world.source, scenario: document },
    {
      sha256: async (bytes) => sha256Hex(bytes),
      advanceReadBoundary: boundary,
      driver: (run) => {
        const previous = last;
        last = run;
        if (previous !== undefined)
          chain = chain.then(async () => {
            await record(previous);
            await owner.reset();
          });
        chain.catch(() => undefined);
        const driver = new NativeDriver(owner, chain, rules, inspectBoundary);
        drivers.set(run, driver);
        return driver;
      },
    },
  );
  await chain;
  if (last !== undefined) await record(last);
  if (!ran.ok) throw new Error(`the native run refused: ${ran.error.code} ${ran.error.path}`);
  // A soak that already asks for the native execution policy must also meet its authored assertions.
  if (directory === "long-runs" && declaredLearning !== "off" && learning.rules === "off") {
    const failed = ran.value.bundle.assertions.filter((assertion) => !assertion.passed);
    if (failed.length)
      throw new Error(
        `${pack}/${scenario} failed assertions: ${failed.map(({ id }) => id).join(", ")}`,
      );
  }
  if (publicFood) {
    const plan = pureRecorded.get("main")!;
    const targets = (run: Rec) =>
      Object.fromEntries(
        records(run.commands, "commands")
          .filter((c) => c.role === "advance")
          .map((c) => [c.step, records(c.partCommands, "parts").map((p) => String(p.targetTime))]),
      );
    const authored = (await pureReference(owner, document)).reference;
    const [original] = records(authored.runs, "authored runs");
    assert.ok(original);
    assert.deepEqual(targets(original), foodPublic.advanceTargets);
    assert.deepEqual(targets(plan), foodPublic.advanceTargets);
    assert.equal(
      stable(scenarioReference(canonicalBytes(authored))),
      stable(golden),
      "authored food golden",
    );
    assert.equal(plan.finalStateHash, foodPublic.finalStateHash);
    const { tenantId, worldId, timelineId, spaceId } = owner.scope;
    const stored = await owner.withSqlClient((client) =>
      client.query(
        `SELECT payload->'kernelEvent' AS event FROM clockgrove.events
       WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4 AND payload ? 'kernelEvent'
       ORDER BY journal_position`,
        [tenantId, worldId, timelineId, spaceId],
      ),
    );
    const native = stored.rows.map((row) => decodeCanonicalNode((row as Rec).event) as Rec);
    const physical = (event: Rec) => [event.type, event.simulationTime, event.payload];
    assert.equal(native.length, foodPublic.eventCount);
    assert.equal(
      stable(native.map(physical)),
      stable(records(plan.events, "events").map(physical)),
    );
    const pin = foodPublic.decisionEvent;
    const event = native[pin.eventIndex]!;
    assert.equal(event.commandId, pin.commandId);
    assert.equal(stable(physical(event)), stable([pin.type, pin.simulationTime, pin.payload]));
    // The pure kernel refuses the repeated expected revision. The native owner serves its
    // original HTTP status and receipt content (NativeDriver.call) with no second event.
    const replay = records(ran.value.bundle.runs, "native runs")[0]!;
    const retry = records(replay.commands, "commands").find((c) => c.step === "eat-one-again");
    const failed = ran.value.bundle.assertions
      .filter((a) => !a.passed)
      .map((a) => a.id)
      .sort();
    assert.equal((retry?.outcome as Rec)?.status, "stored");
    assert.equal(drivers.get("main")?.retries, 1);
    assert.deepEqual(failed, ["retry-refusal-code", "retry-refused"]);
    assert.ok(records(reference.assertions, "pure assertions").every((a) => a.passed));
  }
  const reported = [...drivers].filter(([run]) => plan === undefined || run === plan);
  return reported.map(([run, driver]) => {
    const recorded = pureRecorded.get(run);
    const learning = learningRuns.get(run) ?? recorded;
    const expected = expectedLearned.get(run);
    const expectedRelationships = relationships.get(run);
    const expectedCuts = referenceConsolidations(learning);
    const actualCuts = consolidations.get(run) ?? "missing";
    const goldenRun = golden?.runs.find(({ name }) => name === run);
    let firings: NativeRunParity["firings"];
    if (rules) {
      if (
        recorded === undefined ||
        goldenRun === undefined ||
        (!publicFood &&
          pureRules.find(({ name }) => name === run)?.parts.rules !== goldenRun.parts.rules)
      )
        throw new Error(`the pure run of ${scenario}:${run} disagrees with its rule golden`);
      firings = { actual: fired.get(run) ?? "missing", expected: referenceFirings(recorded) };
    }
    return {
      pack,
      scenario,
      run,
      commands: driver.commands,
      chunks: driver.chunks,
      retries: driver.retries,
      restarts: driver.restarts,
      ms: Math.round(driver.ms),
      actual: actual.get(run) ?? "missing",
      expected: publicFood
        ? foodPublic.finalStateHash
        : (goldenRun?.finalStateHash ?? pure.get(run) ?? "missing"),
      ...(firings === undefined ? {} : { firings }),
      ...(actualCuts || expectedCuts
        ? { consolidations: { actual: actualCuts, expected: expectedCuts } }
        : {}),
      ...(expected === undefined
        ? {}
        : { learned: { actual: learned.get(run) ?? "missing", expected } }),
      ...(expectedRelationships === undefined
        ? {}
        : {
            relationships: {
              actual: related.get(run) ?? "missing",
              expected: expectedRelationships,
            },
          }),
    };
  });
}

/** Compare the native ledger with the original plan, even when it digests its event history. */
async function pureReference(
  owner: NativeWorldOwner,
  document: Rec,
  advanceReadBoundary: "public-command" | "authored" = "authored",
) {
  const observed = new Map<string, RelationshipRevisions>();
  type Lists = { decisions: Rec[]; episodes: Rec[]; beliefs: Rec[]; consolidations: Rec[] };
  const lists = new Map<string, Lists>();
  function capturedFor(run: string): Lists {
    let captured = lists.get(run);
    if (!captured) {
      captured = { decisions: [], episodes: [], beliefs: [], consolidations: [] };
      lists.set(run, captured);
    }
    return captured;
  }
  const ran = await runScenario(
    { artifact: owner.world.artifact, source: owner.world.source, scenario: document },
    {
      sha256: async (bytes) => sha256Hex(bytes),
      advanceReadBoundary,
      onRelationshipRevision(run, eventId, payload) {
        const revisions = observed.get(run) ?? new RelationshipRevisions();
        revisions.add({ eventId, ...payload });
        observed.set(run, revisions);
      },
      ...(document.recording === "summarised"
        ? {
            onLearningRecord(run: string, list: keyof Lists, record: Readonly<Rec>) {
              capturedFor(run)[list].push(record);
            },
          }
        : {}),
    },
  );
  if (!ran.ok) throw new Error(`the pure run refused: ${ran.error.code} ${ran.error.path}`);
  const decoded = decodeCanonicalBytes(ran.value.bytes);
  if (!decoded.ok) throw new Error("the pure reference is not canonical bytes");
  const reference = decoded.value as Rec;
  const relationships = new Map<string, string>();
  const learningRuns = new Map<string, Rec>();
  for (const recorded of reference.runs as Rec[]) {
    const name = String(recorded.name);
    const cognition = recorded.cognition as Rec | undefined;
    const list = cognition?.relationships ?? [];
    const count = Array.isArray(list) ? list.length : Number((list as Rec).count);
    const revisions = observed.get(name);
    if ((revisions?.count ?? 0) !== count)
      throw new Error(`relationship observation count differs from ${name}'s reference (${count})`);
    relationships.set(name, revisions?.summary() ?? "");
    if (document.recording !== "summarised") continue;
    const captured = capturedFor(name);
    for (const key of ["decisions", "episodes", "beliefs", "consolidations"] as const) {
      const summary = (key === "decisions" ? recorded.decisions : cognition?.[key]) as
        | { count: number }
        | undefined;
      if (captured[key].length !== (summary?.count ?? 0))
        throw new Error(`${key} observation count differs from ${name}'s reference`);
    }
    learningRuns.set(name, { decisions: captured.decisions, cognition: captured });
  }
  return { reference, relationships, learningRuns };
}

/** Prints each run's coverage identity and hashes; returns the mismatches. */
export function reportNativeParity(
  runs: readonly NativeRunParity[],
  evidence: "parity" | "public-command parity" | "rules-off control" = "parity",
): string[] {
  const mismatches: string[] = [];
  for (const run of runs) {
    const id = `${run.pack}/${run.scenario}:${run.run}`;
    const match = run.actual === run.expected;
    process.stdout.write(
      `\nnative-owner ${evidence} ${id}: ${match ? "match" : "MISMATCH"} actual ${run.actual} expected ${run.expected} (${run.commands} commands, ${run.chunks} continuation chunks, ${run.retries} retries, ${run.restarts} restarts, ${run.ms} ms)\n`,
    );
    if (!match) mismatches.push(`${id} actual ${run.actual} != expected ${run.expected}`);
    function compare(label: string, pair: NativeRunParity["learned"], detail: string) {
      if (!pair) return;
      const same = pair.actual === pair.expected;
      const result = same
        ? "match"
        : `MISMATCH\nactual:\n${pair.actual}\nexpected:\n${pair.expected}`;
      process.stdout.write(`\nnative-owner ${label} parity ${id}: ${result}\n`);
      if (!same) mismatches.push(`${id} ${detail} differ from the golden`);
    }
    compare("learned", run.learned, "learned beliefs or decisions");
    compare("relationship", run.relationships, "relationship revisions");
    if (run.consolidations && run.consolidations.actual !== run.consolidations.expected)
      mismatches.push(
        `${id} consolidation jobs differ from the reference: ${run.consolidations.actual} != ${run.consolidations.expected}`,
      );
    compare("rule", run.firings, "rule firings or their commands");
  }
  return mismatches;
}
