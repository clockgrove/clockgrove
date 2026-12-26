import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync, renameSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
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
import { fromText } from "../from-text.js";
import { isFileSystemError, pathExists, readCanonicalFile } from "../input.js";
import { type PackFiles, readableSdkSource, readPackDirectory, sdkSource } from "../pack-source.js";
import { buildPorts, packPorts, ports as simulatorPorts } from "../ports.js";
import { readingOption } from "../reading.js";
import { knowledge } from "./knowledge.js";
import { make } from "./make.js";
import { winnability, worstCaseWinnability } from "./winnability.js";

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

/**
 * Replaces the pack's `manifest.json` with `manifest`, all or nothing, and only while it still holds
 * the bytes the build read and is a file of its own. The replacement is first written to a temp
 * file beside it; then a synchronous re-read and byte compare and a synchronous rename commit it
 * with no `await` between them, so a failed write leaves the author's manifest as it was and an
 * edit saved during the build is refused, never overwritten. The temp file is always removed.
 * Returns why it refused, or null once the manifest is replaced.
 */
async function replaceManifest(
  directory: string,
  read: Uint8Array,
  manifest: Uint8Array,
): Promise<string | null> {
  const path = join(directory, "manifest.json");
  const staged = join(directory, `.manifest.json.${randomBytes(8).toString("hex")}.tmp`);
  try {
    await writeFile(staged, manifest, { flag: "wx" });
    // From here to the rename nothing awaits: the check and the commit run with no gap in which
    // this process yields, so an edit saved before the check is seen and refused.
    if (lstatSync(path).isSymbolicLink()) return "the pack manifest is a symbolic link";
    if (Buffer.compare(readFileSync(path), read) !== 0)
      return "the pack manifest changed during the build";
    renameSync(staged, path);
    return null;
  } finally {
    await rm(staged, { force: true });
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
        const { previewSeedProjection, seedGenesis } = await import("../../src/index.js");
        const source = sdkSource(files);
        const ports = {
          ...simulatorPorts,
          ...(resolved.limits === undefined ? {} : { packLimits: resolved.limits }),
        };
        let opening: Uint8Array | undefined;
        const record = join(directory, OPENING_FILE);
        if (declaresOpening(source)) {
          if (resolve(out) === resolve(record))
            return usage("OUT_UNWRITABLE", "--out", "output would overwrite the opening record");
          const seeded = await seedGenesis({ source, artifact: built.value.artifact }, ports);
          if (!seeded.ok) return failed(seeded.error);
          const recorded = await recordOpening(source, seeded.value, ports);
          if (!recorded.ok) return failed(recorded.error);
          opening = recorded.value;
        } else {
          const seeded = await previewSeedProjection(source, ports);
          if (!seeded.ok) return failed(seeded.error);
        }
        const file = encodePackArtifact(
          built.value.artifact,
          opening ? { ...files, openingRunHash: await ports.sha256(opening) } : files,
        );
        try {
          await writeFile(out, file.bytes, { flag: "wx" });
        } catch (error) {
          if (isFileSystemError(error))
            return usage("OUT_UNWRITABLE", "--out", "the output file cannot be created");
          throw error;
        }
        if (changed) {
          let refused: string | null;
          try {
            refused = await replaceManifest(directory, read.manifest, files.manifest);
          } catch (error) {
            if (!isFileSystemError(error)) throw error;
            refused = "the pack manifest cannot be rewritten";
          }
          if (refused !== null) {
            await rm(out, { force: true });
            return usage("PACK_UNWRITABLE", "--pack", refused);
          }
        }
        if (opening) {
          const staged = join(directory, `.${OPENING_FILE}.${randomBytes(8).toString("hex")}.tmp`);
          try {
            await writeFile(staged, opening, { flag: "wx", mode: 0o600 });
            // Never follow a link out of the pack or leave a partially written record.
            renameSync(staged, record);
          } catch (error) {
            await rm(out, { force: true });
            if (isFileSystemError(error))
              return usage("PACK_UNWRITABLE", "--pack", "cannot save the opening record");
            throw error;
          } finally {
            await rm(staged, { force: true });
          }
        }
        const { artifact, unsortedMaterials } = built.value;
        return succeed({
          artifact,
          bundleHash: file.bundleHash,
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
  ["pack from-text", fromText],
  ["pack knowledge", knowledge],
  ["pack validate", validate],
  ["pack winnability", winnability],
  ["pack winnability-worst-case", worstCaseWinnability],
  ["pack build", packBuildCommand(() => buildPorts(process.env))],
  ["pack test", test],
  ["pack make", make],
]);
