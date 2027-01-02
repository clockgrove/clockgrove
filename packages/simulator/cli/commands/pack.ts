import { randomBytes } from "node:crypto";
import { linkSync, lstatSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { open, realpath, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  decodeResource,
  lintWorldPack,
  validateAndBuildWorldPack,
  validateWorldPack,
  type WorldPackBuild,
  type WorldPackPorts,
} from "@clockgrove/world-pack-sdk";
import { declaresOpening, OPENING_FILE, recordOpening } from "../../src/opening-run.js";
import { type CommandSpec, optionValue } from "../args.js";
import { encodePackArtifact, readPackArtifact } from "../artifact.js";
import { failed, succeed, usage } from "../envelope.js";
import { fromBrief } from "../from-brief.js";
import { isFileSystemError, pathExists, readCanonicalFile } from "../input.js";
import { authorManifest, builtManifest } from "../manifest.js";
import { readableSdkSource, readPackDirectory, sdkSource } from "../pack-source.js";
import { buildPorts, packPorts, ports as simulatorPorts } from "../ports.js";
import { readingOption } from "../reading.js";
import { knowledge } from "./knowledge.js";

const validate: CommandSpec = {
  options: ["--pack"],
  run: (options) =>
    readingOption("--pack", async () => {
      const source = readableSdkSource(await readPackDirectory(optionValue(options, "--pack")));
      const validated = await validateWorldPack(source, packPorts);
      if (!validated.ok) return failed(validated.error);
      const { id: packId, version } = validated.value;
      return succeed({ packId, version, findings: lintWorldPack(validated.value) });
    }),
};

/** Record decisions without copying generated hashes or adjacent declarations into source. */
function recordedManifest(bytes: Uint8Array, built: WorldPackBuild) {
  if (![built.materialClasses, built.facts, built.elementClasses].some(({ length }) => length))
    return;
  const original = decodeResource(bytes, "manifest.json") as Record<string, unknown>;
  const manifest = authorManifest({
    ...original,
    ...(built.materialClasses.length && { materialClasses: built.materialClasses }),
    ...(built.facts.length && { facts: built.facts }),
    ...(built.elementClasses.length && { elementClasses: built.elementClasses }),
  });
  return Buffer.compare(manifest, bytes) === 0 ? undefined : manifest;
}

/** Stage every write before committing. Keep the old manifest until the last rename succeeds. */
async function saveBuild(
  directory: string,
  out: string,
  artifact: Uint8Array,
  original: Uint8Array,
  manifest: Uint8Array | undefined,
  opening: Uint8Array | undefined,
) {
  const target = join(directory, "manifest.json");
  const record = join(directory, OPENING_FILE);
  const nonce = randomBytes(16).toString("hex");
  const staged = join(dirname(out), `.artifact.${nonce}.tmp`);
  const next = join(directory, `.manifest.json.${nonce}.tmp`);
  const previous = `${next}.previous`;
  const run = join(directory, `.${OPENING_FILE}.${nonce}.tmp`);
  const temporary = new Set<string>();
  async function stage(path: string, bytes: Uint8Array, mode?: number) {
    const file = await open(path, "wx", mode);
    temporary.add(path);
    try {
      await file.writeFile(bytes);
    } finally {
      await file.close();
    }
  }
  let reason: string | undefined;
  try {
    await stage(staged, artifact);
    if (manifest) {
      reason = "the pack manifest cannot be rewritten";
      await stage(next, manifest);
    }
    if (opening) {
      reason = "cannot save the opening record";
      await stage(run, opening, 0o600);
    }
    // Do not yield between checking the author's bytes and committing the staged files.
    if (manifest) {
      reason = "the pack manifest cannot be rewritten";
      if (lstatSync(target).isSymbolicLink())
        return usage("PACK_UNWRITABLE", "--pack", "the pack manifest is a symbolic link");
      if (Buffer.compare(readFileSync(target), original) !== 0)
        return usage("PACK_UNWRITABLE", "--pack", "the pack manifest changed during the build");
      if (opening) {
        linkSync(target, previous);
        temporary.add(previous);
      }
    }
    // Link exclusively, even if another writer created the output during staging.
    reason = undefined;
    linkSync(staged, out);
    try {
      if (manifest) {
        reason = "the pack manifest cannot be rewritten";
        renameSync(next, target);
        temporary.delete(next);
      }
      if (opening) {
        reason = "cannot save the opening record";
        renameSync(run, record);
        temporary.delete(run);
      }
    } catch (error) {
      unlinkSync(out);
      if (manifest && opening && !temporary.has(next)) {
        temporary.delete(previous);
        renameSync(previous, target);
      }
      throw error;
    }
    return null;
  } catch (error) {
    if (!isFileSystemError(error)) throw error;
    return reason
      ? usage("PACK_UNWRITABLE", "--pack", reason)
      : usage("OUT_UNWRITABLE", "--out", "the output file cannot be created");
  } finally {
    await Promise.all(Array.from(temporary, (file) => rm(file, { force: true })));
  }
}

/** `ports`, or how to make them when the command runs (the model the environment configures). */
export function packBuildCommand(ports: WorldPackPorts | (() => WorldPackPorts)): CommandSpec {
  return {
    options: ["--pack", "--out"],
    run: async (options) => {
      let resolved: WorldPackPorts;
      try {
        resolved = typeof ports === "function" ? ports() : ports;
      } catch (error) {
        const { message } = error as Error;
        const name = message.startsWith("MATERIAL_SORT")
          ? "MATERIAL_SORT_URL"
          : "FACT_PROPOSAL_URL";
        return usage("BAD_ENVIRONMENT", name, message);
      }
      const out = optionValue(options, "--out");
      if (await pathExists(out))
        return usage("OUT_EXISTS", "--out", "the output path already exists");
      return readingOption("--pack", async () => {
        const directory = optionValue(options, "--pack");
        const read = await readPackDirectory(directory);
        const built = await validateAndBuildWorldPack(readableSdkSource(read), resolved);
        if (!built.ok) return failed(built.error);
        const { pack, build } = built.value;
        const { originalManifest, ...original } = read;
        const files = { ...original, manifest: builtManifest(build) };
        // The built pack's seed world passes every state check over the whole of it (#1964), so a
        // pack a world could not be born from is not written.
        const { seedGenesis } = await import("../../src/genesis.js");
        const source = sdkSource(files);
        const ports = {
          ...simulatorPorts,
          ...(resolved.limits === undefined ? {} : { packLimits: resolved.limits }),
        };
        let opening: Uint8Array | undefined;
        const seeded = await seedGenesis({ source, artifact: build.artifact }, ports);
        if (!seeded.ok) return failed(seeded.error);
        if (declaresOpening(source)) {
          if (
            basename(out) === OPENING_FILE &&
            (await realpath(dirname(out)).catch(() => undefined)) === (await realpath(directory))
          )
            return usage("OUT_UNWRITABLE", "--out", "output would overwrite the opening record");
          const recorded = await recordOpening(source, seeded.value, ports);
          if (!recorded.ok) return failed(recorded.error);
          opening = recorded.value;
        }
        const file = encodePackArtifact(
          build.artifact,
          opening ? { ...files, openingRunHash: await ports.sha256(opening) } : files,
        );
        const refusal = await saveBuild(
          directory,
          out,
          file.bytes,
          originalManifest ?? read.manifest,
          recordedManifest(originalManifest ?? read.manifest, build),
          opening,
        );
        if (refusal) return refusal;
        const { artifact, unsortedMaterials, missingFacts } = build;
        return succeed({
          artifact,
          bundleHash: file.bundleHash,
          ...(pack.nameFinding && { findings: [pack.nameFinding] }),
          ...(missingFacts && { missingFacts }),
          // Fire, water, heat and cold leave these alone until a class sorts them.
          ...(unsortedMaterials.length && { unsortedMaterials }),
        });
      });
    },
  };
}

const test: CommandSpec = {
  options: ["--artifact"],
  run: (options) =>
    readingOption("--artifact", async () => {
      const file = readPackArtifact(await readCanonicalFile(optionValue(options, "--artifact")));
      const { runPackChecks } = await import("./pack-checks.js");
      const checks = await runPackChecks(file);
      const result = { artifact: file.artifact, bundleHash: file.bundleHash, checks };
      return checks.every((check) => check.status === "passed")
        ? succeed(result)
        : failed(null, result);
    }),
};

export const PACK_COMMANDS: ReadonlyMap<string, CommandSpec> = new Map([
  ["pack from-brief", fromBrief],
  ["pack knowledge", knowledge],
  ["pack validate", validate],
  ["pack build", packBuildCommand(() => buildPorts(process.env))],
  ["pack test", test],
]);
