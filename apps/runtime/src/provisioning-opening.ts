import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";
import { decodeCanonicalBytes, type GenesisBundle } from "@clockgrove/simulator";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function unpackSource(input: unknown) {
  if (!record(input) || !Object.hasOwn(input, "openingBytes"))
    return { source: input, openingBytes: undefined };
  const { openingBytes, ...source } = input;
  return { source, openingBytes };
}

/** Pack check proves the history. Installation checks transport integrity and the exact seed
 * without running the opening a second time. Null refuses the input, undefined is ordinary birth. */
export function checkedOpening(
  bytes: unknown,
  durationMs: bigint | undefined,
  bundle: GenesisBundle,
): string | null | undefined {
  if (durationMs === undefined) return bytes === undefined ? undefined : null;
  if (!(bytes instanceof Uint8Array)) return null;
  const decoded = decodeCanonicalBytes(bytes);
  if (!decoded.ok || !record(decoded.value)) return null;
  const { checksum, ...body } = decoded.value;
  const { run, resume } = body;
  if (
    body.kind !== "clockgrove.opening-run" ||
    body.version !== 1 ||
    body.genesisBundleHash !== bundle.bundleHash ||
    body.durationMs !== durationMs ||
    !record(body.artifact) ||
    body.artifact.contentHash !== bundle.artifact.contentHash ||
    !record(run) ||
    run.startStateHash !== bundle.finalStateHash ||
    !record(run.finalState) ||
    run.finalState.simulationTime !== bundle.state.simulationTime + durationMs ||
    !record(run.replay) ||
    run.replay.matches !== true ||
    run.replay.replayedStateHash !== run.finalStateHash ||
    !Array.isArray(run.events) ||
    !Array.isArray(body.cognitiveEvents) ||
    !record(resume) ||
    !Array.isArray(resume.schedules) ||
    typeof resume.randomState !== "string" ||
    sha256Hex(canonicalBytes(body)) !== checksum
  )
    return null;
  return new TextDecoder().decode(bytes);
}
