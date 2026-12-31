import { access, cp, readdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";
import {
  decodeResource,
  encodeResource,
  type MaterialDecisionPort,
  WORLD_PACK_BUILD_TOOL_VERSION,
} from "@clockgrove/world-pack-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { packBuildCommand } from "../../cli/commands/pack.js";
import { packPorts } from "../../cli/ports.js";
import { decodeCanonicalBytes } from "../../src/canonical-decode.js";
import {
  type ArtifactDocument,
  packBuild as build,
  type CheckRow,
  packTest,
  REPO_ROOT,
  readEnvelope,
  runExecutable,
  stableBytes,
  tamperArtifact,
  temporaryDirectory,
} from "./helpers.js";

let scratch: Awaited<ReturnType<typeof temporaryDirectory>>;
let fixtureArtifact: string;

beforeAll(async () => {
  scratch = await temporaryDirectory();
  fixtureArtifact = join(scratch.path, "fixture.artifact");
  expect((await build("worlds/fixture", fixtureArtifact)).run.exitCode).toBe(0);
});
afterAll(() => scratch.dispose());

/** A copy of the fixture pack with one resource byte appended, so its manifest sha256 no longer matches. */
async function mismatchedPack(name: string): Promise<string> {
  const directory = join(scratch.path, name);
  await cp(join(REPO_ROOT, "worlds/fixture"), directory, { recursive: true });
  const resource = join(directory, "resources/archetypes/keeper.json");
  await writeFile(resource, Buffer.concat([await readFile(resource), Buffer.from(" ")]));
  return directory;
}

describe("pack validate", () => {
  it("accepts a committed pack with one versioned result document", async () => {
    const run = await runExecutable(["pack", "validate", "--pack", "worlds/fixture"]);
    const envelope = readEnvelope(run.stdout);
    expect(run.exitCode).toBe(0);
    expect(envelope).toMatchObject({
      kind: "clockgrove.cli-result",
      version: 1,
      command: "pack validate",
      status: "ok",
      exitCode: 0,
      refusal: null,
      result: {
        packId: "clockgrove.test-world",
        version: "1.7.0",
        findings: [],
      },
    });
  });
});

describe("pack build", () => {
  it("writes a pack artifact file and reports the artifact reference and the file bundleHash", async () => {
    const out = join(scratch.path, "fixture-report.artifact");
    const { run, envelope } = await build("worlds/fixture", out);
    expect(run.exitCode).toBe(0);
    const result = envelope.result as { artifact: Record<string, string>; bundleHash: string };
    expect(result.artifact).toMatchObject({
      packId: "clockgrove.test-world",
      version: "1.7.0",
      buildToolVersion: WORLD_PACK_BUILD_TOOL_VERSION,
    });
    const decoded = decodeCanonicalBytes(new Uint8Array(await readFile(out)));
    if (!decoded.ok) throw new Error("artifact file is not canonical bytes");
    const { bundleHash, ...withoutHash } = decoded.value as Record<string, unknown>;
    expect(withoutHash.kind).toBe("clockgrove.pack-artifact");
    expect(withoutHash.artifact).toEqual(result.artifact);
    expect(bundleHash).toBe(result.bundleHash);
    expect(sha256Hex(canonicalBytes(withoutHash))).toBe(result.bundleHash);
  });

  it("is reproducible: the same pack from a copy at another path gives an identical file and result", async () => {
    const copy = join(scratch.path, "copies/fixture-copy");
    await cp(join(REPO_ROOT, "worlds/fixture"), copy, { recursive: true });
    const again = await build(copy, join(scratch.path, "again.artifact"));
    expect(again.run.exitCode).toBe(0);
    expect(
      Buffer.compare(
        await readFile(join(scratch.path, "again.artifact")),
        await readFile(fixtureArtifact),
      ),
    ).toBe(0);
    const original = await build("worlds/fixture", join(scratch.path, "original.artifact"));
    expect(Buffer.compare(stableBytes(again.envelope), stableBytes(original.envelope))).toBe(0);
  });

  it("exits 2 and leaves an existing --out file unchanged", async () => {
    const out = join(scratch.path, "existing.artifact");
    await writeFile(out, "keep me");
    const { run, envelope } = await build("worlds/fixture", out);
    expect(run.exitCode).toBe(2);
    expect(envelope.status).toBe("usage");
    expect(envelope.refusal).toMatchObject({ code: "OUT_EXISTS", path: "--out" });
    expect(await readFile(out, "utf8")).toBe("keep me");
  });

  it("exits 1 with the SDK refusal unchanged and writes no file when the SDK refuses the build", async () => {
    const out = join(scratch.path, "refused.artifact");
    const { run, envelope } = await build(await mismatchedPack("build-mismatch"), out);
    expect(run.exitCode).toBe(1);
    expect(envelope.status).toBe("failed");
    expect(envelope.refusal).toMatchObject({
      code: "HASH_MISMATCH",
      path: "manifest.archetypes[0].sha256",
    });
    await expect(access(out)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

/** A copy of the fixture pack whose keeper archetype declares physics with a free-text material. */
async function physicalPack(
  name: string,
  material: "generic" | "ice" = "generic",
): Promise<string> {
  const directory = join(scratch.path, name);
  await cp(join(REPO_ROOT, "worlds/fixture"), directory, { recursive: true });
  const path = "archetypes/keeper.json";
  const resource = join(directory, "resources", path);
  const archetype = decodeResource(await readFile(resource), path) as {
    components: Record<string, unknown>;
  };
  const type = "clockgrove.physics";
  archetype.components[type] = {
    type,
    version: 1,
    state: {
      movable: true,
      mass: 70,
      material: "icy pond surface",
      shape: "capsule",
      breakable: false,
    },
  };
  const bytes = encodeResource(archetype);
  await writeFile(resource, bytes);
  const manifestPath = join(directory, "manifest.json");
  const manifest = decodeResource(await readFile(manifestPath), "manifest.json") as {
    archetypes: { path: string; sha256: string }[];
    components: { type: string; version: number }[];
  };
  manifest.components.push({ type, version: 1 });
  // The keeper's added physics changes the seed projection, including the chosen class.
  const expectedSeedProjectionHash =
    material === "ice"
      ? "24f0657c6ff69197a02a717e591508883896ec8c367a46c2248775be6fff1963"
      : "7859c4429fa1c6091e791cc47fe22ba7e400bd588bb4d5a217ee99adf1bd2639";
  for (const entry of manifest.archetypes) if (entry.path === path) entry.sha256 = sha256Hex(bytes);
  await writeFile(manifestPath, encodeResource({ ...manifest, expectedSeedProjectionHash }));
  return directory;
}

const manifestOf = async (directory: string) =>
  decodeResource(await readFile(join(directory, "manifest.json")), "manifest.json") as {
    materialClasses?: unknown;
  };

describe("pack build records material classes in the pack", () => {
  it("writes the record into manifest.json; a second CLI build changes nothing and gives the same file", async () => {
    const pack = await physicalPack("physical");
    const first = await build(pack, join(scratch.path, "physical-1.artifact"));
    expect(first.run.exitCode).toBe(0);
    const recorded = await readFile(join(pack, "manifest.json"));
    expect((await manifestOf(pack)).materialClasses).toEqual([
      { material: "icy pond surface", class: "generic", classified: false },
    ]);
    const second = await build(pack, join(scratch.path, "physical-2.artifact"));
    expect(second.run.exitCode).toBe(0);
    expect(Buffer.compare(await readFile(join(pack, "manifest.json")), recorded)).toBe(0);
    expect(
      Buffer.compare(
        await readFile(join(scratch.path, "physical-2.artifact")),
        await readFile(join(scratch.path, "physical-1.artifact")),
      ),
    ).toBe(0);
    expect(Buffer.compare(stableBytes(second.envelope), stableBytes(first.envelope))).toBe(0);
  });

  it("decides once with a decision model; the rebuild of the written pack makes no call", async () => {
    const pack = await physicalPack("decided", "ice");
    const asked: string[] = [];
    const decision: MaterialDecisionPort = {
      budget: 4,
      async decide({ material }) {
        asked.push(material);
        return { kind: "chosen", label: "ice" };
      },
    };
    const command = packBuildCommand({ ...packPorts, materialDecision: decision });
    const run = (out: string) => command.run({ "--pack": pack, "--out": join(scratch.path, out) });
    const first = await run("decided-1.artifact");
    expect(first.refusal).toBeNull();
    expect(asked).toEqual(["icy pond surface"]);
    expect((await manifestOf(pack)).materialClasses).toEqual([
      { material: "icy pond surface", class: "ice", classified: true },
    ]);
    const second = await run("decided-2.artifact");
    expect(asked).toEqual(["icy pond surface"]);
    expect(second.result).toEqual(first.result);
    // A fresh port on the written pack makes no call either: the record is in the pack's files.
    const fresh = packBuildCommand({
      ...packPorts,
      materialDecision: { ...decision, decide: () => Promise.reject(new Error("called")) },
    });
    const third = await fresh.run({
      "--pack": pack,
      "--out": join(scratch.path, "decided-3.artifact"),
    });
    expect(third.result).toEqual(first.result);
    // The manifest was replaced whole: no staged file is left beside it.
    expect((await readdir(pack)).filter((name) => name.includes("manifest"))).toEqual([
      "manifest.json",
    ]);
  });

  it("refuses, keeping the newer manifest, when the author saves it during the build", async () => {
    const pack = await physicalPack("edited", "ice");
    const manifestPath = join(pack, "manifest.json");
    let saved: Uint8Array = new Uint8Array();
    const command = packBuildCommand({
      ...packPorts,
      materialDecision: {
        budget: 4,
        async decide() {
          const manifest = decodeResource(await readFile(manifestPath), "manifest.json") as {
            version: string;
          };
          saved = encodeResource({ ...manifest, version: "1.99.0" });
          await writeFile(manifestPath, saved);
          return { kind: "chosen", label: "ice" };
        },
      },
    });
    const out = join(scratch.path, "edited.artifact");
    const result = await command.run({ "--pack": pack, "--out": out });
    expect(result.refusal).toMatchObject({ code: "PACK_UNWRITABLE", path: "--pack" });
    expect(Buffer.compare(await readFile(manifestPath), saved)).toBe(0);
    await expect(access(out)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses a manifest that links to another pack's, leaving that pack unchanged", async () => {
    const other = await physicalPack("linked-target");
    const pack = await physicalPack("linked");
    const before = await readFile(join(other, "manifest.json"));
    await rename(join(pack, "manifest.json"), join(scratch.path, "linked-own-manifest.json"));
    await symlink(join(other, "manifest.json"), join(pack, "manifest.json"));
    const out = join(scratch.path, "linked.artifact");
    const { run, envelope } = await build(pack, out);
    expect(run.exitCode).toBe(2);
    expect(envelope.refusal).toMatchObject({ code: "PACK_UNWRITABLE", path: "--pack" });
    expect(Buffer.compare(await readFile(join(other, "manifest.json")), before)).toBe(0);
    await expect(access(out)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("pack test", () => {
  // pack.long-run.test.ts runs pack test on the reference fixture pack, cut to one small scenario.
  it("passes every check for the committed fixture pack", async () => {
    const { run, checks } = await packTest(fixtureArtifact);
    expect(run.exitCode).toBe(0);
    expect(checks).toEqual([
      { name: "artifact-integrity", scenario: null, status: "passed" },
      { name: "seed-genesis", scenario: null, status: "passed" },
      { name: "scenario-assertions", scenario: "neutral-conformance", status: "passed" },
      { name: "golden-match", scenario: "neutral-conformance", status: "passed" },
      { name: "scenario-assertions", scenario: "rule-chain", status: "passed" },
      { name: "golden-match", scenario: "rule-chain", status: "passed" },
    ]);
  });

  const DEFECTS: readonly {
    readonly name: string;
    readonly edit: (document: ArtifactDocument) => void;
    readonly failing: CheckRow["name"];
    readonly scenario: string | null;
    readonly refusal: { readonly code: string; readonly path: string; readonly message?: string };
    readonly skipped: readonly string[];
  }[] = [
    {
      name: "an altered golden",
      edit: (document) => {
        document.goldens[0]!.bytes = Buffer.from("not the golden").toString("base64");
      },
      failing: "golden-match",
      scenario: "neutral-conformance",
      refusal: {
        code: "GOLDEN_MISMATCH",
        path: "goldens/neutral-conformance.json",
        message:
          "the scenario bundle differs from the embedded reference: <reference is not a reference file>",
      },
      skipped: [],
    },
    {
      name: "a reference that records another output",
      edit: (document) => {
        const golden = document.goldens[0]!;
        const reference = JSON.parse(Buffer.from(golden.bytes, "base64").toString("utf8"));
        reference.sha256 = "0".repeat(64);
        reference.runs[0].parts.events = "0".repeat(64);
        golden.bytes = Buffer.from(JSON.stringify(reference)).toString("base64");
      },
      failing: "golden-match",
      scenario: "neutral-conformance",
      refusal: {
        code: "GOLDEN_MISMATCH",
        path: "goldens/neutral-conformance.json",
        message: "the scenario bundle differs from the embedded reference: runs[main].events",
      },
      skipped: [],
    },
    {
      name: "an altered resource byte",
      edit: (document) => {
        const bytes = Buffer.from(
          document.source.resources["archetypes/keeper.json"] ?? "",
          "base64",
        );
        document.source.resources["archetypes/keeper.json"] = Buffer.concat([
          bytes,
          Buffer.from(" "),
        ]).toString("base64");
      },
      failing: "artifact-integrity",
      scenario: null,
      refusal: { code: "HASH_MISMATCH", path: "manifest.archetypes[0].sha256" },
      skipped: [
        "seed-genesis",
        "scenario-assertions",
        "golden-match",
        "scenario-assertions",
        "golden-match",
      ],
    },
    {
      name: "an artifact reference field that differs from the rebuilt source",
      edit: (document) => {
        document.artifact.contentHash = "0".repeat(64);
      },
      failing: "artifact-integrity",
      scenario: null,
      refusal: { code: "ARTIFACT_MISMATCH", path: "artifact.contentHash" },
      skipped: [],
    },
  ];

  for (const [index, defect] of DEFECTS.entries()) {
    it(`exits 1 naming the failing check for ${defect.name}`, async () => {
      const planted = join(scratch.path, `planted-${index}.artifact`);
      await writeFile(
        planted,
        tamperArtifact(new Uint8Array(await readFile(fixtureArtifact)), defect.edit),
      );
      const { run, envelope, checks } = await packTest(planted);
      expect(run.exitCode).toBe(1);
      expect(envelope.status).toBe("failed");
      expect(checks.filter((check) => check.status === "failed")).toEqual([
        { name: defect.failing, scenario: defect.scenario, status: "failed" },
      ]);
      expect(
        checks.filter((check) => check.status === "skipped").map((check) => check.name),
      ).toEqual(defect.skipped);
      const result = envelope.result as { checks: { status: string; refusal: unknown }[] };
      expect(result.checks.find((check) => check.status === "failed")?.refusal).toMatchObject(
        defect.refusal,
      );
    });
  }
});

describe("unreadable inputs", () => {
  it("exits 3 naming --pack for a missing pack directory and for a manifest that is not SDK resource JSON", async () => {
    const missing = await runExecutable([
      "pack",
      "validate",
      "--pack",
      join(scratch.path, "no-such-pack"),
    ]);
    expect(missing.exitCode).toBe(3);
    expect(readEnvelope(missing.stdout)).toMatchObject({
      status: "unreadable",
      result: null,
      refusal: { code: "INPUT_UNREADABLE", path: "--pack" },
    });
    const directory = await mismatchedPack("bad-manifest");
    await writeFile(join(directory, "manifest.json"), "{ not json");
    const out = join(scratch.path, "bad-manifest.artifact");
    const { run, envelope } = await build(directory, out);
    expect(run.exitCode).toBe(3);
    expect(envelope.refusal).toMatchObject({ code: "NOT_PACK_SOURCE", path: "--pack" });
    await expect(access(out)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("exits 3 naming --artifact for a file that is not canonical bytes or is another document kind", async () => {
    for (const [bytes, code] of [
      [new TextEncoder().encode("plain text"), "NOT_CANONICAL_BYTES"],
      [canonicalBytes({ kind: "clockgrove.simulation-state", version: 1 }), "NOT_PACK_ARTIFACT"],
    ] as const) {
      const path = join(scratch.path, `unreadable-${code}.artifact`);
      await writeFile(path, bytes);
      const run = await runExecutable(["pack", "test", "--artifact", path]);
      expect(run.exitCode).toBe(3);
      expect(readEnvelope(run.stdout)).toMatchObject({
        status: "unreadable",
        exitCode: 3,
        result: null,
        refusal: { code, path: "--artifact" },
      });
    }
  });
});

describe("envelope", () => {
  it("differs between identical invocations only in observations", async () => {
    const first = readEnvelope(
      (await runExecutable(["pack", "validate", "--pack", "worlds/fixture"])).stdout,
    );
    const absolute = ["pack", "validate", "--pack", join(REPO_ROOT, "worlds/fixture")];
    const second = readEnvelope((await runExecutable(absolute, scratch.path)).stdout);
    expect(Buffer.compare(stableBytes(first), stableBytes(second))).toBe(0);
    expect(Object.keys(first).sort()).toEqual([
      "command",
      "exitCode",
      "kind",
      "observations",
      "refusal",
      "result",
      "status",
      "version",
    ]);
    expect(Object.keys(first.observations).sort()).toEqual([
      "durationMs",
      "peakMemoryBytes",
      "peakMemoryNullReason",
      "runtime",
    ]);
  });
});
