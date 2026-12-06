import { join } from "node:path";
import { decodeCanonicalNode } from "@clockgrove/application";
import type { CommandEnvelope } from "@clockgrove/contracts";
import {
  canonicalBytes,
  executeWorldKernel,
  sha256Hex,
  type WorldKernelInput,
  type WorldKernelOutcome,
} from "@clockgrove/kernel";
import { runScenario, type ScenarioKernelDriver } from "@clockgrove/simulator";
import { REPO_ROOT } from "../../../../packages/simulator/cli/repo.js";
import { decodeCanonicalBytes } from "../../../../packages/simulator/src/canonical-decode.js";
import { scenarioDocument } from "../journal-parity.js";
import type { NativeWorldOwner } from "./native-harness.js";

// Native-owner parity: a committed Wave 1 scenario's plans (main and each variant) run through the
// simulator's scenario engine with a driver that sends every command to POST /v1/runtime/commands,
// every continuation chunk to the trusted owner RPC, and every restart step to a replaced runtime
// that has lost its local storage. The engine still steps with the pure kernel; the native side is
// checked where it is authoritative: the final state hash PostgreSQL holds, against a pure run's.
// The native owner executes no pack rules until the native-owner Objective (issue 525), so both runs
// record rule intents without running them, and the reference is the pure run with rules off, not
// the golden, which runs them (docs/w7-rule-golden-review.md).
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
}

class NativeDriver implements ScenarioKernelDriver {
  commands = 0;
  chunks = 0;
  retries = 0;
  restarts = 0;
  readonly started = performance.now();
  ms = 0;
  private readonly answered = new Map<string, string>();

  constructor(
    private readonly owner: NativeWorldOwner,
    private readonly ready: Promise<void>,
  ) {}

  async call(input: WorldKernelInput): Promise<WorldKernelOutcome | undefined> {
    await this.ready;
    const call = input as unknown as {
      readonly input: { readonly command: CommandEnvelope<string, unknown> };
      readonly continuation?: unknown;
    };
    const { command } = call.input;
    const pure = executeWorldKernel(input);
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
    const response = await this.owner.submit(command);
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
        `${command.commandId}: native ${response.status} ${body}, pure ok=${pure.ok}`,
      );
    this.commands += 1;
    return pure;
  }

  /** Awaits the owner's perception passes scheduled so far. */
  private async settle(): Promise<void> {
    const query = new URLSearchParams(this.owner.scope).toString();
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

/** Relationship revisions in each edge's order, edges by ID. */
const relationshipLines = (revisions: readonly Rec[]) =>
  [...revisions]
    .sort((left, right) =>
      left.relationshipId === right.relationshipId
        ? Number(left.revision) - Number(right.revision)
        : String(left.relationshipId) < String(right.relationshipId)
          ? -1
          : 1,
    )
    .map(relationshipLine)
    .join("\n");

/** A reference run's relationship revisions, including runs with an empty stream. */
function referenceRelationships(run: Rec | undefined): string | undefined {
  if (run === undefined) return undefined;
  const listed = ((run.cognition as Rec | undefined)?.relationships ?? []) as Rec;
  const count = Array.isArray(listed) ? listed.length : Number(listed.count);
  if (count === 0) return "";
  return relationshipLines(records(listed, "cognition.relationships"));
}

/** The stored relationship revisions, with their event IDs. */
async function nativeRelationships(owner: NativeWorldOwner): Promise<string> {
  const rows = JSON.parse(
    await owner.sql(
      `SELECT coalesce(json_agg(payload || jsonb_build_object('eventId', event_id)), '[]')
         FROM clockgrove.cognitive_events WHERE event_type = 'RelationshipRevised'`,
    ),
  ) as Rec[];
  return relationshipLines(rows);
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
 * Runs every plan of `worlds/<pack>/<directory>/<scenario>` through the native owner, with rule
 * execution off, and checks each against the pure kernel's run of the same document.
 */
export async function nativeScenarioParity(
  owner: NativeWorldOwner,
  scenario: string,
  directory: "scenarios" | "long-runs" = "scenarios",
): Promise<NativeRunParity[]> {
  const pack = owner.packName;
  const { document: recorded } = await scenarioDocument(
    join(REPO_ROOT, "worlds", pack, directory, `${scenario}.json`),
  );
  // A native world learns under its own belief policy (issue 498: `beliefPolicyOf`, learning is
  // opt-out per world), and a document's `learning: "off"` has no native counterpart. The pure side
  // therefore runs such a document (the Wave 1 long runs, which opt out for their small-step-vs-
  // aggregate equivalence, not checked here) under the world's policy too, so both sides learn alike.
  const { learning: _optOut, ...learning } = recorded as Rec;
  const document: Rec = { ...learning, rules: "off" };
  const reference = await pureReference(owner, document);
  const pure = new Map(
    (reference.runs as Rec[]).map((run) => [String(run.name), String(run.finalStateHash)]),
  );
  const pureRecorded = new Map((reference.runs as Rec[]).map((run) => [String(run.name), run]));
  const learned = new Map<string, string>();
  const related = new Map<string, string>();
  const drivers = new Map<string, NativeDriver>();
  const actual = new Map<string, string>();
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
            actual.set(previous, await finalHash(owner));
            learned.set(previous, await nativeLearned(owner));
            related.set(previous, await nativeRelationships(owner));
            drivers.get(previous)!.ms = performance.now() - drivers.get(previous)!.started;
            await owner.reset();
          });
        chain.catch(() => undefined);
        const driver = new NativeDriver(owner, chain);
        drivers.set(run, driver);
        return driver;
      },
    },
  );
  await chain;
  if (last !== undefined) {
    actual.set(last, await finalHash(owner));
    learned.set(last, await nativeLearned(owner));
    related.set(last, await nativeRelationships(owner));
    drivers.get(last)!.ms = performance.now() - drivers.get(last)!.started;
  }
  if (!ran.ok) throw new Error(`the native run refused: ${ran.error.code} ${ran.error.path}`);
  return [...drivers].map(([run, driver]) => {
    const expected = referenceLearned(pureRecorded.get(run));
    const expectedRelationships = referenceRelationships(pureRecorded.get(run));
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
      expected: pure.get(run) ?? "missing",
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
 * The pure kernel's run of `document`, decoded from its canonical bytes as a golden is. A summarised
 * document (the long runs) records each list as a `{ count, digest }` summary, not its records
 * (`RecordList`, bundle.ts). When such a run recorded beliefs, the document is run again in full
 * recording, which changes no state hash, so its beliefs, episodes, decisions and relationships can be compared
 * with the native side's. A run that learns nothing is not rerun: full recording of the neutral
 * fixture's 30-day run takes some 2.7 GB of heap beside the native owner.
 */
async function pureReference(owner: NativeWorldOwner, document: Rec): Promise<Rec> {
  const run = async (scenario: Rec) => {
    const ran = await runScenario(
      { artifact: owner.world.artifact, source: owner.world.source, scenario },
      { sha256: async (bytes) => sha256Hex(bytes) },
    );
    if (!ran.ok) throw new Error(`the pure run refused: ${ran.error.code} ${ran.error.path}`);
    const decoded = decodeCanonicalBytes(canonicalBytes(ran.value.bundle));
    if (!decoded.ok) throw new Error("the pure reference is not canonical bytes");
    return decoded.value as Rec;
  };
  const reference = await run(document);
  const summarisedBeliefs = (reference.runs as Rec[]).some((recorded) =>
    ["beliefs", "relationships"].some((member) => {
      const listed = (recorded.cognition as Rec | undefined)?.[member];
      return listed !== undefined && !Array.isArray(listed) && Number((listed as Rec).count) > 0;
    }),
  );
  if (!summarisedBeliefs) return reference;
  const { recording: _summarised, ...full } = document;
  return run(full);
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
  }
  return mismatches;
}
