import { randomBytes } from "node:crypto";
import { linkSync, lstatSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  buildWorldPack,
  encodeResource,
  lintWorldPack,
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
import { type PackFiles, readableSdkSource, readPackDirectory, sdkSource } from "../pack-source.js";
import { buildPorts, packPorts, ports as simulatorPorts } from "../ports.js";
import { readingOption } from "../reading.js";
import { knowledge } from "./knowledge.js";
import { winnability, worstCaseWinnability } from "./winnability.js";

const validate: CommandSpec = {
  options: ["--pack"],
  run: (options) =>
    readingOption("--pack", async () => {
      const source = readableSdkSource(await readPackDirectory(optionValue(options, "--pack")));
      const validated = await validateWorldPack(source, {
        ...packPorts,
        requireLivingObjectives: true,
      });
      if (!validated.ok) return failed(validated.error);
      const { id: packId, version } = validated.value;
      return succeed({ packId, version, findings: lintWorldPack(validated.value) });
    }),
};

/**
 * The pack's files with `manifest.json` carrying the build's recorded `materialClasses`, `facts`
 * and `elementClasses`, and whether that changed the manifest bytes. A pack with no record is left as it is.
 */
function recordedFiles(
  files: PackFiles,
  built: WorldPackBuild,
): { files: PackFiles; changed: boolean } {
  if (![built.materialClasses, built.facts, built.elementClasses].some(({ length }) => length))
    return { files, changed: false };
  const manifest = encodeResource((built.source as { manifest: unknown }).manifest);
  const changed = Buffer.compare(manifest, files.manifest) !== 0;
  return { files: changed ? { ...files, manifest } : files, changed };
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
  let output = true;
  let reason = "the pack manifest cannot be rewritten";
  try {
    await writeFile(staged, artifact, { flag: "wx" });
    output = false;
    if (manifest) await writeFile(next, manifest, { flag: "wx" });
    if (opening) {
      reason = "cannot save the opening record";
      await writeFile(run, opening, { flag: "wx", mode: 0o600 });
    }
    // Link exclusively, even if another writer created the output during staging.
    output = true;
    linkSync(staged, out);
    output = false;
    let replaced = false;
    try {
      if (manifest) {
        reason = "the pack manifest cannot be rewritten";
        if (lstatSync(target).isSymbolicLink()) {
          unlinkSync(out);
          return usage("PACK_UNWRITABLE", "--pack", "the pack manifest is a symbolic link");
        }
        if (Buffer.compare(readFileSync(target), original) !== 0) {
          unlinkSync(out);
          return usage("PACK_UNWRITABLE", "--pack", "the pack manifest changed during the build");
        }
        if (opening) linkSync(target, previous);
        renameSync(next, target);
        replaced = true;
      }
      if (opening) {
        reason = "cannot save the opening record";
        renameSync(run, record);
      }
    } catch (error) {
      if (replaced) renameSync(previous, target);
      unlinkSync(out);
      throw error;
    }
    return null;
  } catch (error) {
    if (!isFileSystemError(error)) throw error;
    return output
      ? usage("OUT_UNWRITABLE", "--out", "the output file cannot be created")
      : usage("PACK_UNWRITABLE", "--pack", reason);
  } finally {
    await Promise.all(
      [
        staged,
        ...(manifest ? [next] : []),
        ...(opening ? [run] : []),
        ...(manifest && opening ? [previous] : []),
      ].map((file) => rm(file, { force: true })),
    );
  }
}

/**
 * `pack build` under `ports`. It writes the build's recorded material classes back into the pack's
 * `manifest.json`, so a later build of the directory makes no decision call and gives the same file.
 */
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
        const built = await buildWorldPack(readableSdkSource(read), resolved);
        if (!built.ok) return failed(built.error);
        const { files, changed } = recordedFiles(read, built.value);
        // The built pack's seed world passes every state check over the whole of it (#1964), so a
        // pack a world could not be born from is not written.
        const { seedGenesis } = await import("../../src/index.js");
        const source = sdkSource(files);
        const ports = {
          ...simulatorPorts,
          ...(resolved.limits === undefined ? {} : { packLimits: resolved.limits }),
        };
        let opening: Uint8Array | undefined;
        const record = join(directory, OPENING_FILE);
        const seeded = await seedGenesis({ source, artifact: built.value.artifact }, ports);
        if (!seeded.ok) return failed(seeded.error);
        if (declaresOpening(source)) {
          if (resolve(out) === resolve(record))
            return usage("OUT_UNWRITABLE", "--out", "output would overwrite the opening record");
          const recorded = await recordOpening(source, seeded.value, ports);
          if (!recorded.ok) return failed(recorded.error);
          opening = recorded.value;
        }
        const file = encodePackArtifact(
          built.value.artifact,
          opening ? { ...files, openingRunHash: await ports.sha256(opening) } : files,
        );
        const refusal = await saveBuild(
          directory,
          out,
          file.bytes,
          read.manifest,
          changed ? files.manifest : undefined,
          opening,
        );
        if (refusal) return refusal;
        const { artifact, unsortedMaterials, missingFacts } = built.value;
        return succeed({
          artifact,
          bundleHash: file.bundleHash,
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
  ["pack winnability", winnability],
  ["pack winnability-worst-case", worstCaseWinnability],
  ["pack build", packBuildCommand(() => buildPorts(process.env))],
  ["pack test", test],
]);
