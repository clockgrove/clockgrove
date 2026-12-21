import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  buildWorldPack,
  encodeResource,
  lintWorldPack,
  validateWorldPack,
  type WorldPackBuild,
  type WorldPackPorts,
} from "@clockgrove/world-pack-sdk";
import { type CommandSpec, optionValue } from "../args.js";
import { encodePackArtifact, readPackArtifact } from "../artifact.js";
import { failed, succeed, usage } from "../envelope.js";
import { fromBrief } from "../from-brief.js";
import { fromText } from "../from-text.js";
import { isFileSystemError, pathExists, readCanonicalFile } from "../input.js";
import { type PackFiles, readableSdkSource, readPackDirectory } from "../pack-source.js";
import { packPorts } from "../ports.js";
import { readingOption } from "../reading.js";
import { checkWinnability } from "../winnability.js";
import { privateGameCommand, winnability } from "./winnability.js";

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
 * The pack's files with `manifest.json` carrying the build's recorded `materialClasses`, and whether
 * that changed the manifest bytes. A pack without free-text physics materials is left as it is.
 */
function recordedFiles(
  files: PackFiles,
  built: WorldPackBuild,
): { files: PackFiles; changed: boolean } {
  if (built.materialClasses.length === 0) return { files, changed: false };
  const manifest = encodeResource((built.source as { manifest: unknown }).manifest);
  const changed = Buffer.compare(manifest, files.manifest) !== 0;
  return { files: changed ? { ...files, manifest } : files, changed };
}

/**
 * `pack build` under `ports`. It writes the build's recorded material classes back into the pack's
 * `manifest.json`, so a later build of the directory makes no decision call and gives the same file.
 */
export function packBuildCommand(ports: WorldPackPorts): CommandSpec {
  return {
    options: ["--pack", "--out"],
    run: async (options) => {
      const out = optionValue(options, "--out");
      if (await pathExists(out))
        return usage("OUT_EXISTS", "--out", "the output path already exists");
      return readingOption("--pack", async () => {
        const directory = optionValue(options, "--pack");
        const read = await readPackDirectory(directory);
        const built = await buildWorldPack(readableSdkSource(read), ports);
        if (!built.ok) return failed(built.error);
        const { files, changed } = recordedFiles(read, built.value);
        const file = encodePackArtifact(built.value.artifact, files);
        try {
          await writeFile(out, file.bytes, { flag: "wx" });
        } catch (error) {
          if (isFileSystemError(error))
            return usage("OUT_UNWRITABLE", "--out", "the output file cannot be created");
          throw error;
        }
        if (changed) {
          try {
            await writeFile(join(directory, "manifest.json"), files.manifest);
          } catch (error) {
            if (!isFileSystemError(error)) throw error;
            await rm(out, { force: true });
            return usage("PACK_UNWRITABLE", "--pack", "the pack manifest cannot be rewritten");
          }
        }
        return succeed({ artifact: built.value.artifact, bundleHash: file.bundleHash });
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
  ["pack validate", validate],
  ["pack winnability", winnability],
  [
    "pack winnability-worst-case",
    privateGameCommand((definition) => checkWinnability(definition, "worst-case")),
  ],
  ["pack build", packBuildCommand(packPorts)],
  ["pack test", test],
]);
