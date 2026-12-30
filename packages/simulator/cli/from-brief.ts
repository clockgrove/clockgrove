import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DomainValidationError, parseDestination } from "@clockgrove/domain";
import { buildWorldPack, encodeResource } from "@clockgrove/world-pack-sdk";
import { previewSeedProjection } from "../src/genesis.js";
import { runScenario } from "../src/scenario/index.js";
import { type CommandSpec, optionValue } from "./args.js";
import { briefPack, FRAME } from "./brief-pack.js";
import { briefScenario, briefSidecars } from "./brief-scenario.js";
import { checkBrief, type NamedBrief } from "./commands/brief.js";
import { failed, succeed, usage } from "./envelope.js";
import { isFileSystemError, pathExists } from "./input.js";
import { packPorts, ports } from "./ports.js";
import { referenceBytes, scenarioReference } from "./reference.js";

export const fromBrief: CommandSpec = {
  options: ["--brief", "--out"],
  run: async (options) => {
    const checked = await checkBrief.run(options);
    if (checked.status !== "ok") return checked;
    const out = optionValue(options, "--out");
    if (await pathExists(out))
      return usage("OUT_EXISTS", "--out", "the output path already exists");
    const brief = (checked.result as { brief: NamedBrief }).brief;
    for (const [index, landmark] of brief.landmarks.entries()) {
      try {
        parseDestination(
          {
            kind: "pose",
            pose: { frameId: FRAME, frameVersion: 1, coordinates: landmark.at!.map(BigInt) },
          },
          `landmarks[${index}]`,
        );
      } catch (error) {
        if (!(error instanceof DomainValidationError)) throw error;
        return failed({
          code: "invalid-input",
          path: error.path.replace(".pose.coordinates", ".at"),
          message: error.message.replace(".pose.coordinates", ".at"),
        });
      }
    }
    const source = await briefPack(brief);
    const preview = await previewSeedProjection(source, ports);
    if (!preview.ok) return failed(preview.error);
    source.manifest.expectedSeedProjectionHash = preview.value.actual;
    const built = await buildWorldPack(source, packPorts);
    if (!built.ok) return failed(built.error);
    const scenario = briefScenario(brief, {
      id: source.manifest.id,
      version: source.manifest.version,
    });
    const run = await runScenario({ source, artifact: built.value.artifact, scenario }, ports);
    if (!run.ok) return failed(run.error);
    if (run.value.bundle.assertions.some((assertion) => assertion.passed !== true))
      return failed({
        code: "ASSERTION_FAILED",
        path: "scenario.assertions",
        message: "the generated quest did not complete",
      });
    const files: Record<string, Uint8Array> = {
      "manifest.json": encodeResource(source.manifest),
      "scenarios/quest.json": encodeResource(scenario),
      "goldens/quest.json": referenceBytes(scenarioReference(run.value.bytes)),
      ...Object.fromEntries(
        Object.entries(source.resources).map(([path, bytes]) => [`resources/${path}`, bytes]),
      ),
      ...Object.fromEntries(
        Object.entries(briefSidecars(brief)).map(([path, value]) => [path, encodeResource(value)]),
      ),
    };
    // Publish only a completely generated pack; a failed invocation owns no partial output.
    let staging: string | undefined;
    try {
      await mkdir(dirname(out), { recursive: true });
      staging = await mkdtemp(join(dirname(out), ".brief-"));
      for (const [path, bytes] of Object.entries(files)) {
        const target = join(staging, path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, bytes, { flag: "wx" });
      }
      if (await pathExists(out))
        return usage("OUT_EXISTS", "--out", "the output path already exists");
      await rename(staging, out);
      staging = undefined;
    } catch (error) {
      if (isFileSystemError(error))
        return usage("OUT_UNWRITABLE", "--out", "the output directory cannot be created");
      throw error;
    } finally {
      if (staging !== undefined) await rm(staging, { recursive: true, force: true });
    }
    return succeed({
      artifact: built.value.artifact,
      files: Object.keys(files).sort(),
      scenario: "quest",
    });
  },
};
