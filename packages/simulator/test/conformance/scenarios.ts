import { subscribe, unsubscribe } from "node:diagnostics_channel";
import {
  compareWithReference,
  describeMismatch,
  keepOutput,
  parseReference,
  referenceBytes,
  scenarioReference,
} from "../../cli/reference.js";
import { fromBase64, toWireRequest, type WireRequest, type WireResponse } from "../../cli/wire.js";
import { decodeCanonicalBytes } from "../../src/canonical-decode.js";
import { type PackValidation, packRuleIds } from "./checks.js";
import { CHECKS, type ConformanceProblem, throwIfProblems } from "./failure.js";
import {
  bytesEqual,
  describeDifference,
  removeActualReference,
  writeActualReference,
} from "./golden.js";
import type { LoadedPack } from "./pack-source.js";
import {
  type Observation,
  ResourceLedger,
  type RuntimeRun,
  runInNode,
  runInWorkers,
  startWorkers,
  type WorkersSession,
} from "./runtime.js";

type Rec = Record<string, any>;

/**
 * One scenario run on one runtime: the observations next to the bundle hash. Observations are
 * measured by the harness and are not part of the hashed bundle.
 */
export interface RunReport {
  readonly pack: string;
  readonly scenario: string;
  readonly runtime: string;
  readonly bundleHash: string;
  readonly durationMs: number;
  readonly peakMemoryBytes: number | null;
  readonly peakMemoryNullReason: string | null;
}

/** Problems with a report: a missing runtime, duration, peak memory (or its reason) or hash. */
export function reportProblems(report: Partial<Record<keyof RunReport, unknown>>): string[] {
  const problems: string[] = [];
  if (typeof report.runtime !== "string" || report.runtime === "")
    problems.push("runtime identifier is missing");
  if (
    typeof report.durationMs !== "number" ||
    !Number.isFinite(report.durationMs) ||
    report.durationMs < 0
  )
    problems.push("duration is missing");
  if (report.peakMemoryBytes === null || report.peakMemoryBytes === undefined) {
    if (typeof report.peakMemoryNullReason !== "string" || report.peakMemoryNullReason === "")
      problems.push("peak memory is missing and no reason is stated for null");
  } else if (typeof report.peakMemoryBytes !== "number" || !(report.peakMemoryBytes >= 0)) {
    problems.push("peak memory is not a number of bytes");
  }
  if (typeof report.bundleHash !== "string" || !/^[0-9a-f]{64}$/u.test(report.bundleHash))
    problems.push("bundle hash is missing");
  return problems;
}

/** The run-observations problems of a list of reports, each naming pack, scenario and runtime. */
export function reportListProblems(
  pack: string,
  reports: readonly Partial<Record<keyof RunReport, unknown>>[],
): ConformanceProblem[] {
  return reports.flatMap((report) =>
    reportProblems(report).map((detail) => ({
      pack,
      check: CHECKS.observations,
      detail: `scenario ${String(report.scenario)} on ${String(report.runtime)}: ${detail}`,
    })),
  );
}

/** Fails when any report lacks its runtime identifier, duration, peak memory (or reason) or hash. */
export function checkRunReports(
  pack: string,
  reports: readonly Partial<Record<keyof RunReport, unknown>>[],
): void {
  throwIfProblems(reportListProblems(pack, reports));
}

export function toReport(
  pack: string,
  scenario: string,
  bundleHash: string,
  observation: Observation,
): RunReport {
  return { pack, scenario, bundleHash, ...observation };
}

interface Decoded {
  readonly bytes: Uint8Array;
  readonly bundle: Rec;
}

/** `known`, when given, is another run's decoded bundle: bytes equal to its bytes are not decoded again. */
function decodeRun(run: RuntimeRun, known?: Decoded | string): Decoded | string {
  const response: WireResponse = run.response;
  if (!response.ok)
    return `${response.stage} refused: ${response.code} at ${response.path}: ${response.message}`;
  const bytes = fromBase64(response.bundle);
  if (known !== undefined && typeof known !== "string" && bytesEqual(bytes, known.bytes))
    return { bytes, bundle: known.bundle };
  const decoded = decodeCanonicalBytes(bytes);
  if (!decoded.ok || typeof decoded.value !== "object" || decoded.value === null)
    return "the returned bytes are not a canonical bundle";
  return { bytes, bundle: decoded.value as Rec };
}

export interface ScenarioEvidence {
  readonly scenario: string;
  readonly bytes: Uint8Array;
  readonly bundle: Rec;
  readonly reports: readonly RunReport[];
}

export interface RunScenariosResult {
  readonly evidence: readonly ScenarioEvidence[];
  readonly reports: readonly RunReport[];
}

export interface CheckScenariosOptions {
  /** Also run in workerd and check Node/Workers parity (default). Node-only skips both. */
  readonly workers?: boolean;
  /**
   * Also run in Node (default). Workerd-only (`node: false`) checks the workerd run alone against
   * the reference, which the per-PR suite already matched in Node.
   */
  readonly node?: boolean;
  /**
   * workerd sessions that replay scenarios side by side (default 1), longest output first. Only a
   * workerd-only run (`node: false`) uses more than one; the Node run is in-process.
   */
  readonly workersSessions?: number;
  /**
   * Check that some rule of the pack emits an intent in some scenario (default). When false that
   * pack-level check is skipped: a caller replaying one scenario at a time sets it, since the per-PR
   * suite checks the pack's coverage.
   */
  readonly ruleIntents?: boolean;
  /**
   * A running workerd session to replay the scenarios on instead of starting one; its caller owns
   * and disposes it. Only a run with Node (one session) uses it. A session still starting is awaited
   * only by a scenario that is not among `workersRuns`.
   */
  readonly session?: WorkersSession | Promise<WorkersSession>;
  /**
   * workerd runs of some scenarios already sent to `session`, by scenario name, each with the request
   * it sent. A scenario whose request differs from the one built here is sent again.
   */
  readonly workersRuns?: ReadonlyMap<string, EarlyRun>;
  /**
   * Node runs of some scenarios already started, by scenario name, each with its request. A scenario
   * whose request differs from the one built here is run again.
   */
  readonly nodeRuns?: ReadonlyMap<string, EarlyRun>;
  /** The pack's `validatePack` result, when the caller already has it, for the rule-intent check. */
  readonly validation?: PackValidation;
}

/** A run started before `checkScenarios` and the request it was started with. */
export interface EarlyRun {
  readonly request: WireRequest;
  readonly run: Promise<RuntimeRun>;
}

/** The early run of `name` when it was started with exactly `request`. */
function earlyRun(
  runs: ReadonlyMap<string, EarlyRun> | undefined,
  name: string,
  request: WireRequest,
): Promise<RuntimeRun> | undefined {
  const early = runs?.get(name);
  return early !== undefined && sameRequest(early.request, request) ? early.run : undefined;
}

/** The same request, resources in the same order: what `JSON.stringify` of both would compare. */
function sameRequest(left: WireRequest, right: WireRequest): boolean {
  const paths = Object.keys(left.resources);
  const others = Object.keys(right.resources);
  return (
    left.manifest === right.manifest &&
    left.scenario === right.scenario &&
    left.builtAs === right.builtAs &&
    paths.length === others.length &&
    paths.every(
      (path, index) => path === others[index] && left.resources[path] === right.resources[path],
    )
  );
}

/**
 * Settles when the next request from this process has been written, by undici's own signal. Race it
 * with the answer, so a request that never signals still lets the caller go on.
 */
function requestSent(): Promise<void> {
  return new Promise((resolve) => {
    const channel = "undici:request:bodySent";
    const done = () => {
      unsubscribe(channel, done);
      resolve();
    };
    subscribe(channel, done);
  });
}

interface ScenarioOutcome {
  readonly problems: readonly ConformanceProblem[];
  readonly evidence: ScenarioEvidence | undefined;
  readonly reports: readonly RunReport[];
}

/**
 * Runs every committed scenario in Node and in workerd and checks parity, assertions, references,
 * observations and rule-intent coverage. Workers and temporary directories are disposed even when a
 * check fails; each run's full output is kept in its `outputsDirectory`, and on a mismatch the actual
 * reference is written next to the committed one; both are reported by path.
 * With `workers: false` only the Node run, its assertions, golden, observations and rule intents
 * are checked. With `node: false` the workerd run is the one checked, and `workersSessions`
 * workerd sessions may share the scenarios; results are collected in the pack's scenario order.
 * With `ruleIntents: false` the rule-intent coverage check is skipped.
 */
export async function checkScenarios(
  pack: LoadedPack,
  ledger: ResourceLedger = new ResourceLedger(),
  options: CheckScenariosOptions = {},
): Promise<RunScenariosResult> {
  const withWorkers = options.workers ?? true;
  const withNode = options.node ?? true;
  if (!withNode && !withWorkers) throw new Error("checkScenarios needs at least one runtime");
  const sessions = withNode ? 1 : Math.max(1, options.workersSessions ?? 1);
  const problems: ConformanceProblem[] = [];
  const add = (check: string, detail: string) => problems.push({ pack: pack.name, check, detail });
  const evidence: ScenarioEvidence[] = [];
  const reports: RunReport[] = [];
  const goldens = new Map(pack.goldens.map((golden) => [golden.name, golden.bytes]));

  const checkOne = async (
    scenario: LoadedPack["scenarios"][number],
    starting: WorkersSession | Promise<WorkersSession> | undefined,
  ): Promise<ScenarioOutcome> => {
    const found: ConformanceProblem[] = [];
    const note = (check: string, detail: string) => found.push({ pack: pack.name, check, detail });
    const request = await toWireRequest({
      manifestBytes: pack.manifestBytes,
      resourceBytes: pack.resourceBytes,
      media: pack.source.media,
      scenarioBytes: scenario.bytes,
    });
    const reused =
      starting !== undefined && starting === options.session
        ? earlyRun(options.workersRuns, scenario.name, request)
        : undefined;
    const nodeRun = withNode ? earlyRun(options.nodeRuns, scenario.name, request) : undefined;
    const session = starting === undefined || reused !== undefined ? undefined : await starting;
    // workerd is its own process, so the two runs go side by side: the Node run, which holds this
    // process to its end, starts once the request to workerd has left.
    const sending = withNode && session !== undefined ? requestSent() : undefined;
    const sent =
      reused ?? (session === undefined ? undefined : runInWorkers(pack.name, session, request));
    const [workers, node] = await Promise.all([
      sent,
      withNode
        ? (nodeRun ?? Promise.race([sending, sent]).then(() => runInNode(request)))
        : undefined,
    ]);
    const nodeDecoded = node === undefined ? undefined : decodeRun(node);
    const workersDecoded = workers === undefined ? undefined : decodeRun(workers, nodeDecoded);
    const label = `scenario ${scenario.name}`;
    if (typeof nodeDecoded === "string") note(CHECKS.parity, `${label}: Node run: ${nodeDecoded}`);
    if (typeof workersDecoded === "string")
      note(CHECKS.parity, `${label}: Workers run: ${workersDecoded}`);
    if (typeof nodeDecoded === "string" || typeof workersDecoded === "string")
      return { problems: found, evidence: undefined, reports: [] };
    // The checked run: Node's, or workerd's when Node does not run.
    const checked = (nodeDecoded ?? workersDecoded)!;
    const checkedHash = String(checked.bundle.bundleHash);
    const workersHash =
      workersDecoded === undefined ? undefined : String(workersDecoded.bundle.bundleHash);

    const runReports: RunReport[] = [];
    if (node !== undefined)
      runReports.push(toReport(pack.name, scenario.name, checkedHash, node.observation));
    if (workers !== undefined && workersHash !== undefined)
      runReports.push(toReport(pack.name, scenario.name, workersHash, workers.observation));
    for (const report of runReports) console.info(`conformance-run ${JSON.stringify(report)}`);

    if (
      nodeDecoded !== undefined &&
      workersDecoded !== undefined &&
      (!bytesEqual(nodeDecoded.bytes, workersDecoded.bytes) || checkedHash !== workersHash)
    ) {
      const difference = describeDifference(nodeDecoded.bytes, workersDecoded.bytes);
      note(
        CHECKS.parity,
        `${label}: Node and Workers bundles differ (hashes ${checkedHash} and ${workersHash}); differing bundle fields: ${
          typeof difference === "string" ? difference : difference.fields.join(", ")
        }`,
      );
    }

    const failed = (checked.bundle.assertions as Rec[])
      .filter((assertion) => assertion.passed !== true)
      .map((assertion) => String(assertion.id));
    if (failed.length > 0)
      note(CHECKS.assertions, `${label}: failing assertions: ${failed.join(", ")}`);

    const golden = goldens.get(scenario.name);
    const referenceHash = golden === undefined ? null : (parseReference(golden)?.sha256 ?? null);
    const outputPath = await keepOutput(
      pack.directory,
      scenario.name,
      checked.bytes,
      referenceHash,
    );
    if (golden === undefined) {
      const path = await writeActualReference(
        pack,
        scenario.name,
        referenceBytes(scenarioReference(checked.bytes, checked.bundle)),
      );
      note(
        CHECKS.golden,
        `${label}: no reference is committed under goldens/${scenario.name}.json; the actual reference (bundle hash ${checkedHash}) was written to ${path} and the full output to ${outputPath}; review them and copy the reference to goldens/${scenario.name}.json`,
      );
    } else {
      const comparison = compareWithReference(golden, checked.bytes, checked.bundle);
      if (comparison.match) await removeActualReference(pack, scenario.name);
      else {
        const path = await writeActualReference(
          pack,
          scenario.name,
          referenceBytes(comparison.actual),
        );
        const text = await describeMismatch(
          pack.directory,
          scenario.name,
          referenceHash,
          comparison,
          outputPath,
        );
        note(
          CHECKS.golden,
          `${label}: reference mismatch: ${text}; the actual reference (bundle hash ${checkedHash}) was written to ${path}`,
        );
      }
    }
    const item = {
      scenario: scenario.name,
      bytes: checked.bytes,
      bundle: checked.bundle,
      reports: runReports,
    };
    return { problems: found, evidence: item, reports: runReports };
  };

  try {
    const started =
      pack.scenarios.length === 0 || !withWorkers
        ? [undefined]
        : withNode && options.session !== undefined
          ? [options.session]
          : await Promise.all(
              Array.from({ length: Math.min(sessions, pack.scenarios.length) }, () =>
                startWorkers(pack.name, ledger),
              ),
            );
    // Longest recorded output first, so the longest replay does not start last on a shared session.
    const size = (name: string) => {
      const golden = goldens.get(name);
      return golden === undefined ? 0 : (parseReference(golden)?.size ?? 0);
    };
    const queue = pack.scenarios
      .map((scenario, index) => ({ scenario, index }))
      .sort((a, b) => size(b.scenario.name) - size(a.scenario.name));
    const outcomes: ScenarioOutcome[] = new Array(pack.scenarios.length);
    await Promise.all(
      started.map(async (session) => {
        for (let next = queue.shift(); next !== undefined; next = queue.shift())
          outcomes[next.index] = await checkOne(next.scenario, session);
      }),
    );
    for (const outcome of outcomes) {
      problems.push(...outcome.problems);
      reports.push(...outcome.reports);
      if (outcome.evidence !== undefined) evidence.push(outcome.evidence);
    }

    for (const problem of reportListProblems(pack.name, reports)) problems.push(problem);

    if (options.ruleIntents ?? true) {
      const ruleIds = new Set(await packRuleIds(pack, options.validation));
      const emitted = new Set<string>();
      let counted = false;
      for (const item of evidence)
        for (const run of item.bundle.runs as Rec[])
          if (Array.isArray(run.rules?.intents))
            for (const intent of run.rules.intents) emitted.add(String(intent.ruleId));
          // A summarised run keeps how many intents its rules emitted, not which rules.
          else if (run.rules?.intents?.count > 0) counted = true;
      if (ruleIds.size > 0 && !counted && ![...ruleIds].some((id) => emitted.has(id)))
        add(CHECKS.ruleIntents, "no rule of the pack emits an intent in any committed scenario");
    }
  } finally {
    await ledger.disposeAll();
  }
  throwIfProblems(problems);
  return { evidence, reports };
}
