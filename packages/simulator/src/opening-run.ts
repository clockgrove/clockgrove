import type { CognitiveEventDraft } from "@clockgrove/contracts";
import { canonicalBytes } from "@clockgrove/kernel";
import {
  behaviorPackOf,
  divisionDisagreement,
  type SeedGenesisValue,
  type SeedResult,
  type SimulatorPorts,
  seededPack,
} from "./genesis.js";
import { scenarioContext } from "./scenario/context.js";
import {
  decodeScenario,
  MAIN_RUN,
  SCENARIO_KIND,
  SCENARIO_LIMITS,
  SCENARIO_SCHEMA_VERSION,
} from "./scenario/document.js";
import { executePlan } from "./scenario/engine.js";
import { isRecord, plain, refuse, ScenarioRefusal } from "./scenario/support.js";

export const OPENING_FILE = "opening-run.json";

export function declaresOpening(source: unknown): boolean {
  return (
    isRecord(source) && isRecord(source.manifest) && Object.hasOwn(source.manifest, "openingRun")
  );
}

/** Run only at build and verification. The caller supplies the already checked genesis. */
export async function recordOpening(
  source: unknown,
  seed: SeedGenesisValue,
  ports: SimulatorPorts,
): Promise<SeedResult<Uint8Array>> {
  const pack = seededPack(seed);
  if (!pack?.openingRun) throw new Error("opening recording requires a seeded opening pack");
  const { durationMs } = pack.openingRun;
  const { bundle } = seed;
  const to = bundle.state.simulationTime + durationMs;
  try {
    const scenario = decodeScenario({
      kind: SCENARIO_KIND,
      schemaVersion: SCENARIO_SCHEMA_VERSION,
      name: "opening",
      pack: { id: pack.id, version: pack.version },
      steps: [{ kind: "advance", key: "opening", mode: "live", to, stepMs: durationMs }],
    });
    const cognitiveEvents: { call: number; commandId: string; draft: CognitiveEventDraft }[] = [];
    let remaining = SCENARIO_LIMITS.chunksPerAdvance;
    let resume: Readonly<Record<string, unknown>> | undefined;
    const run = await executePlan(
      {
        ...scenarioContext(source, pack, bundle, scenario, (bytes) => ports.sha256(bytes)),
        advanceReadBoundary: "public-command",
        opening: {
          beforeKernelCall() {
            // Apply one advance budget across look-ahead, rule commands and continuations together.
            if (remaining-- === 0)
              refuse(
                "SCENARIO_BOUND_EXCEEDED",
                "manifest.openingRun.durationMs",
                "opening exceeds the live advance call budget",
              );
          },
          cognitive(call, commandId, draft) {
            cognitiveEvents.push({ call, commandId, draft });
          },
          resume(values) {
            resume = values;
          },
        },
      },
      MAIN_RUN,
      "scenario.steps",
      scenario.steps,
    );
    if (
      !run.replay.matches ||
      !resume ||
      run.finalState.simulationTime !== to ||
      run.commands.some(({ outcome }) => isRecord(outcome) && outcome.status === "refused")
    )
      refuse(
        "OPENING_INCOMPLETE",
        "manifest.openingRun",
        "opening did not reach its target with matching replay",
      );
    // A world of many places is divided as the opening leaves it, which must be possible too.
    const undivided = divisionDisagreement(
      pack,
      behaviorPackOf(pack, bundle.artifact),
      run.finalState,
      resume!.schedules as readonly unknown[],
    );
    if (undivided !== undefined)
      refuse(
        "OPENING_INCOMPLETE",
        "manifest.openingRun",
        `the opening leaves a world its places cannot divide: ${undivided}`,
      );
    const record = {
      kind: "clockgrove.opening-run",
      version: 1,
      genesisBundleHash: bundle.bundleHash,
      artifact: bundle.artifact,
      durationMs,
      // Reconstruct the observers’ positions before each event, including distant sounds.
      startState: bundle.state,
      run,
      resume,
      cognitiveEvents: plain(cognitiveEvents),
    };
    const checksum = await ports.sha256(canonicalBytes(record));
    return { ok: true, value: canonicalBytes({ ...record, checksum }) };
  } catch (error) {
    if (!(error instanceof ScenarioRefusal)) throw error;
    const { code, path, message } = error;
    return { ok: false, error: { code, path, message } };
  }
}
