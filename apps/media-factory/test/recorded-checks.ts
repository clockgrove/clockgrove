import { readFileSync } from "node:fs";
import type { ShadowModelOutcome } from "@clockgrove/application";
import type { ImageFindings } from "@clockgrove/media-factory/ports.js";
import type { UploadChecks } from "../src/checks.js";
import type { MediaFilters, MediaKind, WorldMode } from "../src/ports.js";
import { refusal } from "../src/refusals.js";
import { checksFor, Refused } from "../src/upload.js";

interface Answers {
  readonly findings: ImageFindings;
  readonly classifyCostMicrousd: number;
  readonly describe: { readonly text: string; readonly costMicrousd: number };
  readonly transcribe: { readonly text: string; readonly costMicrousd: number };
  readonly judge: ShadowModelOutcome;
}
const recorded = JSON.parse(
  readFileSync(new URL("./fixtures/recorded-answers.json", import.meta.url), "utf8"),
) as { base: Answers; scenarios: Record<string, Partial<Answers>> };

export const JUDGE_MAX_MICROUSD = 30;
export async function recordedDeps(scenario: string, overrides: Partial<UploadChecks> = {}) {
  const delta = recorded.scenarios[scenario];
  if (delta === undefined) throw new Error(`no recorded scenario ${scenario}`);
  const answers = {
    ...recorded.base,
    ...delta,
    findings: { ...recorded.base.findings, ...delta.findings },
  };
  const calls: string[] = [];
  const deps: UploadChecks = {
    classifier: {
      maxCostMicrousd: () => answers.classifyCostMicrousd,
      classify: async () => (
        calls.push("classifier"),
        { findings: answers.findings, costMicrousd: answers.classifyCostMicrousd }
      ),
    },
    describer: {
      maxCostMicrousd: () => answers.describe.costMicrousd,
      describe: async () => (calls.push("describer"), answers.describe),
    },
    transcriber: {
      maxCostMicrousd: () => answers.transcribe.costMicrousd,
      transcribe: async () => (calls.push("transcriber"), answers.transcribe),
    },
    decider: {
      maxCostMicrousd: () => JUDGE_MAX_MICROUSD,
      pick: async () => (calls.push("decider"), answers.judge),
    },
    ...overrides,
  };
  return { deps, calls };
}

export async function runCheck(
  deps: UploadChecks,
  kind: MediaKind,
  mode: WorldMode,
  file: Uint8Array,
  filters: MediaFilters = { violence: false, hate: false, words: null },
) {
  const checks = checksFor(
    deps,
    async (_item, _adapter, _size, work) => work(),
    () => {},
    true,
  );
  try {
    return {
      status: "passed" as const,
      ...(await checks[kind]({ mode, filters }, file, { signal: AbortSignal.timeout(30000) })),
    };
  } catch (error) {
    if (error instanceof Refused) return refusal(error.category);
    throw error;
  }
}
