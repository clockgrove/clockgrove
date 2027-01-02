import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";

type Observation =
  | "epistemicProvenance"
  | "policyOutcome"
  | "guideEdition"
  | "guideWithdrawal"
  | "embeddingRebuild"
  | "failureProgress";

/** A private measurement from an actual case in the registered Wave 6 native stage. */
export async function recordWave6Observation(
  id: Observation,
  record: {
    readonly file: string;
    readonly fullName: string;
    readonly evidence: Readonly<Record<string, unknown>>;
  },
): Promise<void> {
  const directory = process.env.CLOCKGROVE_WAVE6_EVIDENCE_DIR;
  if (!directory) return;
  await writeFile(path.join(directory, `${id}.${randomUUID()}.json`), JSON.stringify(record), {
    mode: 0o600,
    flag: "wx",
  });
}
