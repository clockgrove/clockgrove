import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { runAssetsCli } from "../src/cli.js";
import { inspectModelInProcess } from "../src/model.js";
import { encodePng } from "../src/png.js";
import { repositoryRoot } from "../src/repository.js";
import { createRiggedModelFixture, modelWithTriangles, rewriteModelJson } from "./model-fixture.js";

/**
 * Runs one command in this process against `world`, with every GLB in it inspected here first, so
 * validation starts no inspection child; the one subprocess run is the first test's.
 */
async function cli(world: string, ...argv: string[]) {
  for (const file of readdirSync(world, { recursive: true, encoding: "utf8" }))
    if (file.endsWith(".glb"))
      await inspectModelInProcess(readFileSync(join(world, file))).catch(() => undefined);
  return runAssetsCli([...argv, "--world", world]);
}

it("the assets executable reads a model manifest and exits with the refusal code", async () => {
  const world = mkdtempSync(join(tmpdir(), "model-cli-"));
  try {
    const { bytes, manifest, profile } = await createRiggedModelFixture();
    mkdirSync(join(world, "assets/source/model-fixture"), { recursive: true });
    mkdirSync(join(world, "reference"));
    const path = join(world, "model.json");
    manifest.output.bounds.max[1] = 3;
    writeFileSync(join(world, manifest.output.path), bytes);
    writeFileSync(path, JSON.stringify(manifest));
    writeFileSync(join(world, "reference/model-target.json"), JSON.stringify(profile));
    const bin = join(repositoryRoot, "packages/assets/bin/clockgrove-assets.mjs");
    const run = spawnSync(process.execPath, [bin, "validate", path, "--world", world], {
      encoding: "utf8",
    });
    expect([run.status, run.stdout]).toEqual([1, ""]);
    expect(run.stderr).toContain(
      "model-fixture/model: MODEL_BOUNDS_MISMATCH: max differs from the default-scene bounds in metres\n",
    );
  } finally {
    rmSync(world, { recursive: true, force: true });
  }
});

it("validates generated rigged GLB facts, world tier budgets and stable refusals through CLI", async () => {
  const world = mkdtempSync(join(tmpdir(), "model-assets-"));
  try {
    const { bytes, manifest, profile } = await createRiggedModelFixture();
    mkdirSync(join(world, "assets/source/model-fixture"), { recursive: true });
    mkdirSync(join(world, "assets/manifests/model-fixture"), { recursive: true });
    mkdirSync(join(world, "reference"), { recursive: true });
    const path = join(world, "assets/manifests/model-fixture/model.json");
    const save = () => writeFileSync(path, JSON.stringify(manifest));
    const run = () => cli(world, "validate", path);
    const refusal = async () => (await run()).stderr;
    writeFileSync(join(world, manifest.output.path), bytes);
    writeFileSync(join(world, "reference/model-target.json"), JSON.stringify(profile));
    save();
    expect(await run()).toEqual({
      status: 0,
      stdout: '{"status":"ok","command":"validate"}\n',
      stderr: "",
    });
    const unused = await createRiggedModelFixture({ unusedSampler: true });
    writeFileSync(join(world, manifest.output.path), unused.bytes);
    manifest.output.sha256 = unused.manifest.output.sha256;
    save();
    expect(await run()).toEqual({
      status: 0,
      stdout: '{"status":"ok","command":"validate"}\n',
      stderr: "",
    });
    writeFileSync(join(world, manifest.output.path), bytes);
    manifest.output.sha256 = createHash("sha256").update(bytes).digest("hex");
    Object.assign(manifest.review, {
      status: "approved",
      reviewer: "fixture-human",
      reviewedAt: "2026-11-10T00:00:00Z",
    });
    save();
    expect((await cli(world, "build")).status).toBe(0);
    expect(readFileSync(join(world, "assets/reviewed/model-fixture.glb"))).toEqual(
      Buffer.from(bytes),
    );
    expect(
      JSON.parse(readFileSync(join(world, "assets/reviewed/models.json"), "utf8"))["model-fixture"]
        .path,
    ).toBe("model-fixture.glb");
    expect((await cli(world, "check")).status).toBe(0);
    cpSync(join(repositoryRoot, "worlds/fixture/assets"), join(world, "assets"), {
      recursive: true,
    });
    cpSync(join(repositoryRoot, "worlds/fixture/reference"), join(world, "reference"), {
      recursive: true,
    });
    expect((await cli(world, "build")).status).toBe(0);
    expect(readFileSync(join(world, "assets/reviewed/model-fixture.glb"))).toEqual(
      Buffer.from(bytes),
    );
    expect(readFileSync(join(world, "assets/reviewed/atlases.json"))).toEqual(
      readFileSync(join(repositoryRoot, "worlds/fixture/assets/reviewed/atlases.json")),
    );
    manifest.output.clips[0]!.loop = false;
    save();
    expect(await refusal()).toContain("MODEL_CLIPS_MISMATCH");
    manifest.output.clips[0]!.loop = true;
    manifest.output.clips[0]!.generated = true;
    save();
    expect(await refusal()).toContain("generated clips require generated-asset provenance");
    manifest.output.clips[0]!.generated = false;
    Object.assign(manifest.output, { rig: { template: "shared", sha256: "a".repeat(64) } });
    save();
    expect(await refusal()).toContain("MODEL_RIG_MISMATCH");
    delete (manifest.output as typeof manifest.output & { rig?: unknown }).rig;
    manifest.source.kind = "generated";
    Object.assign(manifest.provenance, {
      prompt: "test",
      model: "test",
      provider: "test",
      route: "test",
      providerTermsVersion: "test",
      outputGrant: { license: "MIT", plan: "test", commercial: false, relabel: true },
    });
    save();
    expect(await refusal()).toContain("OUTPUT_GRANT_NOT_PERMITTED");
    manifest.source.kind = "authored";
    manifest.provenance = { prompt: null, references: [] };
    manifest.output.triangles = 2;
    save();
    expect(await refusal()).toContain("MODEL_METRIC_MISMATCH: triangles: declared 2, actual 1");
    manifest.output.triangles = 1;
    manifest.output.clips[0]!.durationMs = 500;
    save();
    expect(await refusal()).toContain("MODEL_CLIPS_MISMATCH");
    manifest.output.clips[0]!.durationMs = 1000;
    save();
    profile.tiers.low.triangles = 0;
    writeFileSync(join(world, "reference/model-target.json"), JSON.stringify(profile));
    expect(await refusal()).toContain("MODEL_BUDGET_EXCEEDED: low.triangles: 1 exceeds 0");
    for (const malformed of [
      rewriteModelJson(bytes, (json) => {
        json.asset.version = "1.0";
      }),
      rewriteModelJson(bytes, (json) => {
        json.meshes[0].primitives[0].attributes.POSITION = 999;
      }),
      ...[
        (json: Parameters<Parameters<typeof rewriteModelJson>[1]>[0]) => {
          json.animations[0].channels[0].target.path = "bad";
        },
        (json: Parameters<Parameters<typeof rewriteModelJson>[1]>[0]) => {
          json.animations[0].channels[0].target.node = 999;
        },
        (json: Parameters<Parameters<typeof rewriteModelJson>[1]>[0]) => {
          json.animations[0].channels[0].sampler = 999;
        },
        (json: Parameters<Parameters<typeof rewriteModelJson>[1]>[0]) => {
          json.animations[0].samplers[0].interpolation = "bad";
        },
        (json: Parameters<Parameters<typeof rewriteModelJson>[1]>[0]) => {
          json.animations[0].samplers[0].input = 999;
        },
        (json: Parameters<Parameters<typeof rewriteModelJson>[1]>[0]) => {
          json.animations[0].samplers[0].output = json.animations[0].samplers[0].input;
        },
        (json: Parameters<Parameters<typeof rewriteModelJson>[1]>[0]) => {
          json.animations[0].samplers[0].interpolation = "CUBICSPLINE";
        },
        (json: Parameters<Parameters<typeof rewriteModelJson>[1]>[0]) => {
          json.animations[0].channels.push(json.animations[0].channels[0]);
        },
      ].map((change) => rewriteModelJson(bytes, change)),
      Uint8Array.from(bytes, (value, index) => (index === 4 ? 1 : value)),
      Uint8Array.from(bytes, (value, index) => (index === 12 ? 1 : value)),
    ]) {
      writeFileSync(join(world, manifest.output.path), malformed);
      manifest.output.sha256 = createHash("sha256").update(malformed).digest("hex");
      save();
      const refusal = await run();
      expect(refusal.status).toBe(1);
      expect(refusal.stderr).toContain("MODEL_GLB_INVALID");
    }
    writeFileSync(join(world, manifest.output.path), Buffer.from("not glTF"));
    expect(await refusal()).toContain("MODEL_GLB_INVALID");
  } finally {
    rmSync(world, { recursive: true, force: true });
  }
});

it("accepts PNG and JPEG handoff textures and KTX2 meshopt shipping media through the same CLI", async () => {
  const world = mkdtempSync(join(tmpdir(), "model-media-"));
  try {
    mkdirSync(join(world, "assets/source/model-fixture"), { recursive: true });
    mkdirSync(join(world, "reference"), { recursive: true });
    const path = join(world, "model.json");
    for (const texture of ["png", "jpeg", "ktx2"] as const) {
      const { bytes, manifest, profile } = await createRiggedModelFixture({
        texture,
        meshopt: texture === "ktx2",
        lod: texture === "ktx2",
        generated: texture === "png",
      });
      writeFileSync(join(world, manifest.output.path), bytes);
      // Assetgrove's `sideImages: "embedded"` hand-off validates exactly as an embedded model.
      if (texture === "png") Object.assign(manifest.output, { sideImages: "embedded" });
      writeFileSync(path, JSON.stringify(manifest));
      writeFileSync(join(world, "reference/model-target.json"), JSON.stringify(profile));
      expect(await cli(world, "validate", path), texture).toEqual({
        status: 0,
        stdout: '{"status":"ok","command":"validate"}\n',
        stderr: "",
      });
      if (texture === "png") {
        // A uri beside an embedded image's bufferView is refused, not skipped.
        const both = rewriteModelJson(bytes, (json) => {
          json.images[0].uri = "https://example.com/x.png";
        });
        writeFileSync(join(world, manifest.output.path), both);
        const sha256 = manifest.output.sha256;
        manifest.output.sha256 = createHash("sha256").update(both).digest("hex");
        writeFileSync(path, JSON.stringify(manifest));
        const refusal = await cli(world, "validate", path);
        expect(refusal.status).toBe(1);
        expect(refusal.stderr).toContain("MODEL_GLB_INVALID");
        expect(refusal.stderr).toContain("both bufferView and a non-data: uri");
        // A data: uri beside the bufferView validated before side images and still does.
        const dataUri = rewriteModelJson(bytes, (json) => {
          json.images[0].uri = "data:image/png;base64,AAAA";
        });
        writeFileSync(join(world, manifest.output.path), dataUri);
        manifest.output.sha256 = createHash("sha256").update(dataUri).digest("hex");
        writeFileSync(path, JSON.stringify(manifest));
        expect((await cli(world, "validate", path)).status).toBe(0);
        writeFileSync(join(world, manifest.output.path), bytes);
        manifest.output.sha256 = sha256;
        writeFileSync(path, JSON.stringify(manifest));
      }
      if (texture === "ktx2") {
        manifest.output.lods = 1;
        writeFileSync(path, JSON.stringify(manifest));
        expect((await cli(world, "validate", path)).stderr).toContain(
          "MODEL_METRIC_MISMATCH: lods: declared 1, actual 2",
        );
      }
    }
  } finally {
    rmSync(world, { recursive: true, force: true });
  }
});

it("checks embedded LOD triangle levels and each selected tier through CLI", async () => {
  const world = mkdtempSync(join(tmpdir(), "model-lods-"));
  try {
    const { bytes, manifest, profile } = await createRiggedModelFixture();
    const chain = rewriteModelJson(bytes, (json) => {
      const actor = json.nodes.find((node: { name: string }) => node.name === "actor");
      const primitive = json.meshes[0].primitives[0];
      json.meshes = [6, 2, 1, 1].map((count) => ({
        primitives: Array.from({ length: count }, () => primitive),
      }));
      const alternate = json.nodes.length;
      actor.extensions = { MSFT_lod: { ids: [alternate, alternate + 1] } };
      json.nodes.push(
        { mesh: 1 },
        { mesh: 2 },
        { children: [alternate + 3] },
        { mesh: 3 },
        { mesh: 3 },
      );
      json.scenes[0].nodes.push(alternate + 2, alternate + 4);
      json.extensionsUsed = ["MSFT_lod"];
    });
    expect((await inspectModelInProcess(chain)).levelTriangles).toEqual([7, 3, 2]);
    const nested = rewriteModelJson(chain, (json) => {
      const actor = json.nodes.find((node: { name: string }) => node.name === "actor");
      const [first, second] = actor.extensions.MSFT_lod.ids;
      actor.extensions.MSFT_lod.ids = [first];
      json.nodes[first].extensions = { MSFT_lod: { ids: [second] } };
    });
    expect((await inspectModelInProcess(nested)).levelTriangles).toEqual([7, 3, 2]);
    Object.assign(manifest.output, {
      triangles: 7,
      lods: 3,
      sha256: createHash("sha256").update(chain).digest("hex"),
      levels: [{ triangles: 7 }, { triangles: 3 }, { triangles: 2 }],
      renditions: { low: [1, 2] },
    });
    Object.assign(profile.limits, { triangles: 7, lods: 3 });
    Object.assign(profile.tiers.low, { triangles: 3, lods: 3 });
    mkdirSync(join(world, "assets/source/model-fixture"), { recursive: true });
    mkdirSync(join(world, "reference"));
    const path = join(world, "model.json");
    const save = () => {
      writeFileSync(path, JSON.stringify(manifest));
      writeFileSync(join(world, "reference/model-target.json"), JSON.stringify(profile));
    };
    const run = () => cli(world, "validate", path);
    const refusal = async () => (await run()).stderr;
    writeFileSync(join(world, manifest.output.path), chain);
    save();
    expect(await run()).toEqual({
      status: 0,
      stdout: '{"status":"ok","command":"validate"}\n',
      stderr: "",
    });
    profile.tiers.low.triangles = 2;
    save();
    expect(await refusal()).toContain(
      "MODEL_BUDGET_EXCEEDED: low.triangles: 3 exceeds 2 (level 1)",
    );
    profile.tiers.low.triangles = 3;
    const output = manifest.output as typeof manifest.output & {
      levels: { triangles: number }[];
      renditions: Record<string, number[]>;
    };
    output.levels[1]!.triangles = 4;
    save();
    expect(await refusal()).toContain(
      "MODEL_METRIC_MISMATCH: levels[1].triangles: declared 4, actual 3",
    );
    output.levels[1]!.triangles = 3;
    output.renditions.low = [0];
    save();
    expect(await refusal()).toContain("MODEL_BUDGET_EXCEEDED: low.triangles: 7 exceeds 3");
    output.renditions.low = [3];
    save();
    expect(await refusal()).toContain("ASSET_MANIFEST_INVALID");
    output.renditions.low = [1];
    Object.defineProperty(profile.tiers, "constructor", {
      value: { ...profile.tiers.low, triangles: 6 },
      enumerable: true,
    });
    save();
    expect(await run()).toEqual({
      status: 1,
      stdout: "",
      stderr: "model-fixture/model: MODEL_BUDGET_EXCEEDED: constructor.triangles: 7 exceeds 6\n",
    });
    Object.defineProperty(output.renditions, "constructor", { value: [1], enumerable: true });
    save();
    expect(await run()).toEqual({
      status: 0,
      stdout: '{"status":"ok","command":"validate"}\n',
      stderr: "",
    });
    const otherScene = rewriteModelJson(bytes, (json) => {
      const actor = json.nodes.findIndex((node: { name: string }) => node.name === "actor");
      const inactive = json.nodes.length;
      json.nodes.push({ extensions: { MSFT_lod: { ids: [actor] } } });
      json.scenes.push({ nodes: [inactive] });
      json.extensionsUsed = ["MSFT_lod"];
    });
    expect((await inspectModelInProcess(otherScene)).levelTriangles).toEqual([1, 1]);
    Object.assign(output, {
      triangles: 1,
      lods: 2,
      levels: [{ triangles: 1 }, { triangles: 1 }],
      sha256: createHash("sha256").update(otherScene).digest("hex"),
    });
    profile.tiers.low.triangles = 0;
    writeFileSync(join(world, manifest.output.path), otherScene);
    save();
    expect(await run()).toEqual({
      status: 1,
      stdout: "",
      stderr: "model-fixture/model: MODEL_BUDGET_EXCEEDED: low.triangles: 1 exceeds 0 (level 1)\n",
    });
  } finally {
    rmSync(world, { recursive: true, force: true });
  }
});

it("validates and ships every declared sibling LOD file with tier renditions", async () => {
  const world = mkdtempSync(join(tmpdir(), "model-file-lods-"));
  try {
    const { bytes, manifest, profile } = await createRiggedModelFixture();
    const files = [6, 2, 1].map((triangles) => modelWithTriangles(bytes, triangles));
    const levels = files.map((data, index) => ({
      triangles: [6, 2, 1][index]!,
      path: index ? `assets/source/model-fixture/lod-${index}.glb` : manifest.output.path,
      sha256: createHash("sha256").update(data).digest("hex"),
    }));
    Object.assign(manifest.output, {
      triangles: 6,
      lods: 3,
      sha256: levels[0]!.sha256,
      levels,
      renditions: { low: [1, 2] },
    });
    Object.assign(profile.limits, { triangles: 6, lods: 3 });
    Object.assign(profile.tiers.low, { triangles: 2, lods: 3 });
    mkdirSync(join(world, "assets/source/model-fixture"), { recursive: true });
    mkdirSync(join(world, "assets/manifests/model-fixture"), { recursive: true });
    mkdirSync(join(world, "reference"));
    const path = join(world, "assets/manifests/model-fixture/model.json");
    const save = () => writeFileSync(path, JSON.stringify(manifest));
    const run = () => cli(world, "validate", path);
    const refusal = async () => (await run()).stderr;
    files.forEach((data, index) => writeFileSync(join(world, levels[index]!.path), data));
    writeFileSync(join(world, "reference/model-target.json"), JSON.stringify(profile));
    save();
    expect((await run()).status).toBe(0);
    profile.tiers.low.triangles = 1;
    writeFileSync(join(world, "reference/model-target.json"), JSON.stringify(profile));
    expect(await refusal()).toContain(
      "MODEL_BUDGET_EXCEEDED: low.triangles: 2 exceeds 1 (level 1)",
    );
    profile.tiers.low.triangles = 2;
    writeFileSync(join(world, "reference/model-target.json"), JSON.stringify(profile));
    rmSync(join(world, levels[2]!.path));
    expect(await refusal()).toContain(
      "MODEL_SOURCE_REQUIRED: assets/source/model-fixture/lod-2.glb",
    );
    writeFileSync(join(world, levels[2]!.path), files[1]!);
    expect(await refusal()).toContain("MODEL_HASH_MISMATCH: levels[2].sha256");
    expect(await refusal()).toContain(
      "MODEL_METRIC_MISMATCH: levels[2].triangles: declared 1, actual 2",
    );
    writeFileSync(join(world, levels[2]!.path), files[2]!);
    levels[1]!.triangles = 3;
    save();
    expect(await refusal()).toContain(
      "MODEL_METRIC_MISMATCH: levels[1].triangles: declared 3, actual 2",
    );
    levels[1]!.triangles = 2;
    Object.assign(manifest.review, {
      status: "approved",
      reviewer: "fixture-human",
      reviewedAt: "2026-11-10T00:00:00Z",
    });
    save();
    expect((await cli(world, "build")).status).toBe(0);
    expect(readFileSync(join(world, "assets/reviewed/model-fixture.lod-1.glb"))).toEqual(
      Buffer.from(files[1]!),
    );
    expect(readFileSync(join(world, "assets/reviewed/model-fixture.lod-2.glb"))).toEqual(
      Buffer.from(files[2]!),
    );
    const shipped = JSON.parse(readFileSync(join(world, "assets/reviewed/models.json"), "utf8"))[
      "model-fixture"
    ];
    expect(shipped.levels.map((level: { path: string }) => level.path)).toEqual([
      "model-fixture.glb",
      "model-fixture.lod-1.glb",
      "model-fixture.lod-2.glb",
    ]);
    expect(shipped.renditions).toEqual({ low: [1, 2] });
    expect((await cli(world, "check")).status).toBe(0);
  } finally {
    rmSync(world, { recursive: true, force: true });
  }
});

it("validates, refuses and ships declared side images beside the GLB through CLI", async () => {
  const world = mkdtempSync(join(tmpdir(), "model-side-"));
  try {
    const { bytes, manifest, profile, images } = await createRiggedModelFixture({
      sideImages: true,
    });
    const output = manifest.output as typeof manifest.output & Record<string, unknown>;
    Object.assign(manifest.review, {
      status: "approved",
      reviewer: "fixture-human",
      reviewedAt: "2026-11-16T00:00:00Z",
    });
    const path = join(world, "assets/manifests/model-fixture/model.json");
    const groom = join(world, "assets/source/model-fixture/groom/winter.png");
    const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
    const write = (file: string, data: Uint8Array | string) => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, data);
    };
    const save = () => write(path, JSON.stringify(manifest));
    const glb = (data: Uint8Array) => {
      write(join(world, manifest.output.path), data);
      manifest.output.sha256 = sha(data);
      save();
    };
    const refusal = async () => (await cli(world, "validate", path)).stderr;
    for (const [file, data] of Object.entries(images)) write(join(world, file), data);
    write(join(world, "reference/model-target.json"), JSON.stringify(profile));
    glb(bytes);
    expect(await cli(world, "validate", path)).toEqual({
      status: 0,
      stdout: '{"status":"ok","command":"validate"}\n',
      stderr: "",
    });
    expect((await cli(world, "build")).status).toBe(0);
    const base = sha(images["assets/source/model-fixture/textures/base.png"]!);
    const fur = sha(images["assets/source/model-fixture/groom/winter.png"]!);
    expect(readdirSync(join(world, "assets/reviewed")).sort()).toEqual(
      [
        `model-fixture.${base}.png`,
        `model-fixture.${fur}.png`,
        "model-fixture.glb",
        "models.json",
      ].sort(),
    );
    const shipped = JSON.parse(readFileSync(join(world, "assets/reviewed/models.json"), "utf8"))[
      "model-fixture"
    ];
    expect([shipped.uris, shipped.groom, shipped.tiers]).toEqual([
      {
        "textures/base.png": `model-fixture.${base}.png`,
        "groom/winter.png": `model-fixture.${fur}.png`,
      },
      { winter: { path: `model-fixture.${fur}.png`, sha256: fur } },
      { low: { textures: { baseColor: { path: `model-fixture.${base}.png`, sha256: base } } } },
    ]);
    expect((await cli(world, "check")).status).toBe(0);
    const winter = "groom.winter assets/source/model-fixture/groom/winter.png";
    rmSync(groom);
    expect(await refusal()).toContain(`MODEL_SIDE_IMAGE_REQUIRED: ${winter}: file is missing`);
    const large = encodePng({ width: 8, height: 2, rgba: new Uint8Array(64).fill(255) });
    write(groom, large);
    expect(await refusal()).toContain(`MODEL_SIDE_IMAGE_HASH_MISMATCH: ${winter}: sha256 differs`);
    output.groom = {
      winter: { path: "assets/source/model-fixture/groom/winter.png", sha256: sha(large) },
    };
    save();
    const budget = await refusal();
    expect(budget).toContain(
      `MODEL_SIDE_IMAGE_BUDGET_EXCEEDED: ${winter}: default.textureMaxPx: 8 exceeds 4`,
    );
    expect(budget).toContain(
      `MODEL_SIDE_IMAGE_BUDGET_EXCEEDED: ${winter}: high.textureMaxPx: 8 exceeds 4`,
    );
    expect(budget).not.toContain("low.textureMaxPx");
    write(groom, "not an image");
    output.groom = {
      winter: {
        path: "assets/source/model-fixture/groom/winter.png",
        sha256: sha(Buffer.from("not an image")),
      },
    };
    save();
    expect(await refusal()).toContain(
      `MODEL_SIDE_IMAGE_TYPE: ${winter}: expected a PNG or JPEG image`,
    );
    write(groom, images["assets/source/model-fixture/groom/winter.png"]!);
    output.groom = {
      winter: { path: "assets/source/model-fixture/groom/winter.png", sha256: fur },
    };
    output.eyes = { path: "assets/source/model-fixture/eyes.png", sha256: base };
    write(
      join(world, "assets/source/model-fixture/eyes.png"),
      images["assets/source/model-fixture/textures/base.png"]!,
    );
    save();
    expect(await refusal()).toContain(
      "MODEL_SIDE_IMAGE_UNUSED: eyes assets/source/model-fixture/eyes.png: no .glb image uses it",
    );
    delete output.eyes;
    delete output.groom;
    save();
    expect(await refusal()).toContain(
      "MODEL_SIDE_IMAGE_UNDECLARED: groom/winter.png: assets/source/model-fixture/groom/winter.png is not a declared side image",
    );
    output.groom = {
      winter: { path: "assets/source/model-fixture/groom/winter.png", sha256: fur },
    };
    for (const [uri, why] of [
      ["/groom/winter.png", "absolute uri"],
      ["https://example.com/winter.png", "absolute uri"],
      [
        "../model-fixture/groom/../../winter.png",
        "leaves the model's directory assets/source/model-fixture",
      ],
    ]) {
      glb(
        rewriteModelJson(bytes, (json) => {
          json.images[1].uri = uri;
        }),
      );
      expect(await refusal()).toContain(`MODEL_SIDE_IMAGE_URI_INVALID: ${uri}: ${why}`);
    }
    glb(bytes);
    Object.assign(output, { tiers: { phone: {} } });
    save();
    expect(await refusal()).toContain(
      "MODEL_PROFILE_INVALID: output.tiers names unknown tier phone",
    );
    output.sideImages = "embedded";
    save();
    expect(await refusal()).toContain("ASSET_MANIFEST_INVALID");
  } finally {
    rmSync(world, { recursive: true, force: true });
  }
});
