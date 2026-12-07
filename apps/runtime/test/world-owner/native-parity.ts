import { createHash, type Hash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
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
import { scenarioDocument } from "../journal-parity.js";
import type { NativeResponse, NativeWorldOwner } from "./native-harness.js";

// Native-owner parity: a committed Wave 1 scenario's plans (main and each variant) run through the
// simulator's scenario engine. The driver uses the command endpoint for raw commands and a real
// actor conversation for Tell. It sends every continuation chunk to the trusted owner RPC, and every restart step to a replaced runtime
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
  /** The native journal's firings and commands versus the committed rule-chain reference. */
  readonly firings?: { readonly actual: string; readonly expected: string };
}

class NativeDriver implements ScenarioKernelDriver {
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
      this.chunks += 1;
      return pure;
    }
    const response =
      command.type === "social.tell" ? await this.tell(command) : await this.owner.submit(command);
    await this.settle();
    const body = JSON.stringify(response.body);
    const first = this.answered.get(command.commandId);
    if (first !== undefined) {
      // An exact retry: the owner answers from the stored receipt, as the Journal driver records it.
      if (body !== first) throw new Error(`retry of ${command.commandId} answered differently`);
      this.retries += 1;
      return undefined;
    }
    this.answered.set(command.commandId, body);
    if ((response.status === 200) !== pure.ok)
      throw new Error(
        `${command.commandId} (${command.type} ${stable(command.payload)} at ${stable(command.expected)}): native ${response.status} ${body}, pure ok=${pure.ok}${this.rules ? `\nNative revision: ${await this.owner.sql("SELECT revision FROM clockgrove.partition_states")}\n${await nativeFirings(this.owner)}` : ""}`,
      );
    this.commands += 1;
    return pure;
  }

  /** Attribute Tell through the actor's real capability boundary. */
  private async tell(command: CommandEnvelope<string, unknown>): Promise<NativeResponse> {
    const actor = command.attribution.effectiveActorId;
    const post = (path: string, fields: object) =>
      this.owner.request(path, { version: 1, ...this.owner.scope, ...fields });
    let sessionId = this.actorSessions.get(actor);
    if (sessionId === undefined) {
      await this.owner.sql(`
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
      this.actorSessions.set(actor, sessionId);
    }
    const { schemaVersion: _version, ...fields } = command.payload as Rec;
    const result = await post("/v1/runtime/talk", {
      sessionId,
      messageId: command.commandId,
      text: `fixture:use world.command ${JSON.stringify({ type: command.type, ...fields })}`,
    });
    if (result.status !== 200) return result;
    const proposal = decodeTalkReceipt(result.body).command;
    if (proposal === undefined || proposal.commandId === null)
      throw new Error("Tell never reached the native world validator");
    return { status: proposal.status === "committed" ? 200 : 409, body: proposal };
  }

  /** Awaits native reactions before sending the next command. */
  private async settle(): Promise<void> {
    const query = new URLSearchParams(this.owner.scope).toString();
    if (this.rules) {
      const rules = await this.owner.request(`/scene/rule-passes?${query}`, null);
      if (rules.status !== 200) throw new Error(`rule passes status ${rules.status}`);
    }
    const settled = await this.owner.request(`/scene/perception-passes?${query}`, null);
    if (settled.status !== 200) throw new Error(`perception passes status ${settled.status}`);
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
 * A routine decision's actor, time, choice and the learned refs it read. An episode's ID derives from
 * its source event's ID, which the journal assigns differently from the scenario engine, so a learned
 * episode ref is compared by the episode it names: its source event type and simulation time. A
 * trace lists its refs sorted by ID, so the named refs are sorted again.
 */
const decisionLine = (decision: Rec, episodes: ReadonlyMap<string, string>) =>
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
      `episode(${episode.sourceEventType}@${episode.simulationTime})`,
    ]),
  );

/** Routine decisions: the traces that selected an action. */
const routine = (traces: readonly { decision?: Rec }[]) =>
  traces
    .map(({ decision }) => decision)
    .filter((decision): decision is Rec => decision?.selectedAction !== undefined);

/** A reference run's record list; a summarised list carries no records to compare. */
function records(list: unknown, path: string): Rec[] {
  if (!Array.isArray(list))
    throw new Error(
      `the pure reference's ${path} is not a record list; a summarised run is rerun in full recording`,
    );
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

/** A reference run's beliefs and decisions; undefined when the run records no belief. */
function referenceLearned(run: Rec | undefined): string | undefined {
  const cognition = run?.cognition as Rec | undefined;
  const listed = (cognition?.beliefs ?? []) as Rec;
  const count = Array.isArray(listed) ? listed.length : Number(listed.count);
  if (run === undefined || count === 0) return undefined;
  const beliefs = records(listed, "cognition.beliefs");
  const episodes = episodeNames(records(cognition?.episodes ?? [], "cognition.episodes"));
  return [
    ...beliefs.map(beliefLine),
    ...routine(records(run.decisions, "decisions") as { decision?: Rec }[]).map((decision) =>
      decisionLine(decision, episodes),
    ),
  ].join("\n");
}

/** The stored revisions, in each belief's order, then the receipts' decision traces in commit order. */
async function nativeLearned(owner: NativeWorldOwner): Promise<string> {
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
  return [
    ...beliefs.map(beliefLine),
    ...decisions.map((decision) => decisionLine(decision, episodes)),
  ].join("\n");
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
    rules = false,
  }: {
    readonly directory?: "scenarios" | "long-runs";
    readonly rules?: boolean;
  } = {},
): Promise<NativeRunParity[]> {
  const pack = owner.packName;
  const { document: recorded } = await scenarioDocument(
    join(REPO_ROOT, "worlds", pack, directory, `${scenario}.json`),
  );
  // A native world learns under its own belief policy (issue 498: `beliefPolicyOf`, learning is
  // opt-out per world), and a document's `learning: "off"` has no native counterpart. The pure side
  // therefore runs such a document (the Wave 1 long runs, which opt out for their small-step-vs-
  // aggregate equivalence, not checked here) under the world's policy too, so both sides learn alike.
  const { learning: declaredLearning, ...learning } = recorded as Rec;
  const document: Rec = rules ? learning : { ...learning, rules: "off" };
  const { reference, relationships } = await pureReference(owner, document);
  const golden = rules
    ? parseReference(await readFile(join(REPO_ROOT, "worlds", pack, "goldens", `${scenario}.json`)))
    : undefined;
  if (golden === null) throw new Error(`the ${scenario} rule golden is not a scenario reference`);
  const pureRules = rules ? scenarioReference(canonicalBytes(reference)).runs : [];
  const pure = new Map(
    (reference.runs as Rec[]).map((run) => [String(run.name), String(run.finalStateHash)]),
  );
  const pureRecorded = new Map((reference.runs as Rec[]).map((run) => [String(run.name), run]));
  const learned = new Map<string, string>();
  const related = new Map<string, string>();
  const fired = new Map<string, string>();
  const drivers = new Map<string, NativeDriver>();
  const actual = new Map<string, string>();
  const record = async (run: string) => {
    actual.set(run, await finalHash(owner));
    learned.set(run, await nativeLearned(owner));
    related.set(run, await nativeRelationships(owner));
    if (rules) fired.set(run, await nativeFirings(owner));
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
      driver: (run) => {
        const previous = last;
        last = run;
        if (previous !== undefined)
          chain = chain.then(async () => {
            await record(previous);
            await owner.reset();
          });
        chain.catch(() => undefined);
        const driver = new NativeDriver(owner, chain, rules);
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
  return [...drivers].map(([run, driver]) => {
    const recorded = pureRecorded.get(run);
    const expected = referenceLearned(recorded);
    const expectedRelationships = relationships.get(run);
    const goldenRun = golden?.runs.find(({ name }) => name === run);
    let firings: NativeRunParity["firings"];
    if (rules) {
      if (
        recorded === undefined ||
        goldenRun === undefined ||
        pureRules.find(({ name }) => name === run)?.parts.rules !== goldenRun.parts.rules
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
      expected: goldenRun?.finalStateHash ?? pure.get(run) ?? "missing",
      ...(firings === undefined ? {} : { firings }),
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

/**
 * Read relationships directly from the settled pure run. Compact recording may cover a month
 * of unrelated physical events. Only the existing learned-belief comparison needs full records.
 */
async function pureReference(owner: NativeWorldOwner, document: Rec) {
  const observed = new Map<string, RelationshipRevisions>();
  const run = async (scenario: Rec, observe: boolean) => {
    const ran = await runScenario(
      { artifact: owner.world.artifact, source: owner.world.source, scenario },
      {
        sha256: async (bytes) => sha256Hex(bytes),
        ...(observe
          ? {
              onRelationshipRevision(run: string, eventId: string, payload) {
                const revisions = observed.get(run) ?? new RelationshipRevisions();
                revisions.add({ eventId, ...payload });
                observed.set(run, revisions);
              },
            }
          : {}),
      },
    );
    if (!ran.ok) throw new Error(`the pure run refused: ${ran.error.code} ${ran.error.path}`);
    const decoded = decodeCanonicalBytes(canonicalBytes(ran.value.bundle));
    if (!decoded.ok) throw new Error("the pure reference is not canonical bytes");
    return decoded.value as Rec;
  };
  let reference = await run(document, true);
  let needsBeliefs = false;
  const relationships = new Map<string, string>();
  for (const recorded of reference.runs as Rec[]) {
    const name = String(recorded.name);
    const cognition = recorded.cognition as Rec | undefined;
    const list = cognition?.relationships ?? [];
    const count = Array.isArray(list) ? list.length : Number((list as Rec).count);
    const revisions = observed.get(name);
    if ((revisions?.count ?? 0) !== count)
      throw new Error(`relationship observation count differs from ${name}'s reference (${count})`);
    relationships.set(name, revisions?.summary() ?? "");
    const beliefs = cognition?.beliefs;
    if (beliefs !== undefined && !Array.isArray(beliefs) && Number((beliefs as Rec).count) > 0)
      needsBeliefs = true;
  }
  if (needsBeliefs) {
    const { recording: _summarised, ...full } = document;
    reference = await run(full, false);
  }
  return { reference, relationships };
}

/** Prints each run's coverage identity and hashes; returns the mismatches. */
export function reportNativeParity(runs: readonly NativeRunParity[]): string[] {
  const mismatches: string[] = [];
  for (const run of runs) {
    const id = `${run.pack}/${run.scenario}:${run.run}`;
    const match = run.actual === run.expected;
    process.stdout.write(
      `native-owner parity ${id}: ${match ? "match" : "MISMATCH"} actual ${run.actual} expected ${run.expected} (${run.commands} commands, ${run.chunks} continuation chunks, ${run.retries} retries, ${run.restarts} restarts, ${run.ms} ms)\n`,
    );
    if (!match) mismatches.push(`${id} actual ${run.actual} != expected ${run.expected}`);
    if (run.learned !== undefined) {
      const same = run.learned.actual === run.learned.expected;
      process.stdout.write(
        `native-owner learned parity ${id}: ${same ? "match" : `MISMATCH\nactual:\n${run.learned.actual}\nexpected:\n${run.learned.expected}`}\n`,
      );
      if (!same) mismatches.push(`${id} learned beliefs or decisions differ from the golden`);
    }
    if (run.relationships !== undefined) {
      const same = run.relationships.actual === run.relationships.expected;
      process.stdout.write(
        `native-owner relationship parity ${id}: ${same ? "match" : `MISMATCH\nactual:\n${run.relationships.actual}\nexpected:\n${run.relationships.expected}`}\n`,
      );
      if (!same) mismatches.push(`${id} relationship revisions differ from the golden`);
    }
    if (run.firings !== undefined) {
      const same = run.firings.actual === run.firings.expected;
      process.stdout.write(
        `native-owner rule parity ${id}: ${same ? "match" : `MISMATCH\nactual:\n${run.firings.actual}\nexpected:\n${run.firings.expected}`}\n`,
      );
      if (!same) mismatches.push(`${id} rule firings or their commands differ from the golden`);
    }
  }
  return mismatches;
}
