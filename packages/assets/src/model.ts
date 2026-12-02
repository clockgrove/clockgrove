import { spawnSync } from "node:child_process";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ModelAssetManifest,
  type ModelTargetProfile,
  modelSideImages,
} from "@clockgrove/contracts";
import { ImageUtils } from "@gltf-transform/core";
import { sha256Hex } from "./validate.js";

export interface ModelFacts {
  triangles: number;
  levelTriangles?: readonly number[];
  textureMaxPx: number;
  materials: number;
  bones: number;
  lods: number;
  clips: ModelAssetManifest["output"]["clips"];
  bounds: ModelAssetManifest["output"]["bounds"];
  rig?: ModelAssetManifest["output"]["rig"];
  /** Image `uri`s that are not data URIs, in `images` order. */
  imageUris?: readonly string[];
}

/**
 * Facts or refusals `inspectModelInProcess` found, by the GLB's SHA-256. Nothing bounds or clears
 * it: one entry per distinct GLB for the life of the process, which is why that function is for
 * short-lived test processes and is not exported from the package index.
 */
const inspected = new Map<string, ModelFacts | Error>();

/**
 * For tests: inspects a GLB in this process and keeps the result, so a later `inspectModel` of the
 * same bytes (by `validateModel` or the CLI) reuses it rather than starting a child process. Unlike
 * `inspectModel`'s child, it has no 60-second deadline, and its results are never evicted.
 */
export async function inspectModelInProcess(bytes: Uint8Array): Promise<ModelFacts> {
  const key = sha256Hex(bytes);
  if (!inspected.has(key)) {
    // Loaded on first use: a CLI command that inspects in a child process never pays for it.
    const { inspectGlb } = await import("./inspect-model.mjs");
    inspected.set(
      key,
      await inspectGlb(bytes).catch(
        (error: unknown) =>
          new Error(`MODEL_GLB_INVALID: ${error instanceof Error ? error.message : "invalid GLB"}`),
      ),
    );
  }
  const facts = inspected.get(key)!;
  if (facts instanceof Error) throw facts;
  return facts;
}

/**
 * A separate process keeps the existing synchronous CLI API while the glTF decoders initialize,
 * unless `inspectModelInProcess` already inspected the same bytes.
 */
export function inspectModel(bytes: Uint8Array): ModelFacts {
  const known = inspected.get(sha256Hex(bytes));
  if (known instanceof Error) throw known;
  if (known) return known;
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./inspect-model.mjs", import.meta.url))],
    {
      input: bytes,
      encoding: "utf8",
      // Decision: a malformed/offline asset must not hold the synchronous generation hook indefinitely.
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
    },
  );
  if (result.error || result.status !== 0)
    throw new Error(`MODEL_GLB_INVALID: ${result.error?.message ?? result.stderr}`);
  return JSON.parse(result.stdout) as ModelFacts;
}

export function validateModel(
  manifest: ModelAssetManifest,
  bytes: Uint8Array,
  profile: ModelTargetProfile,
  sources: Readonly<Record<string, Uint8Array>> = {},
): string[] {
  const problems: string[] = [];
  const fail = (code: string, detail: string) =>
    problems.push(`${manifest.assetId}/model: ${code}: ${detail}`);
  if (sha256Hex(bytes) !== manifest.output.sha256)
    fail("MODEL_HASH_MISMATCH", "output.sha256 differs from the GLB bytes");
  let facts: ModelFacts;
  try {
    facts = inspectModel(bytes);
  } catch (error) {
    return [...problems, `${manifest.assetId}/model: ${(error as Error).message}`];
  }
  const declared = manifest.output.levels;
  const fileLevels = declared?.[0]?.path !== undefined;
  const levels: ModelFacts[] = fileLevels
    ? [facts]
    : (facts.levelTriangles ?? [facts.triangles]).map((triangles) => ({ ...facts, triangles }));
  if (fileLevels) {
    if (facts.lods !== 1) fail("MODEL_METRIC_MISMATCH", "levels[0] must be a single-level GLB");
    for (const [index, level] of declared!.entries()) {
      if (index === 0) continue;
      const data = sources[level.path!];
      if (!data) {
        fail("MODEL_SOURCE_REQUIRED", level.path!);
        continue;
      }
      if (sha256Hex(data) !== level.sha256)
        fail("MODEL_HASH_MISMATCH", `levels[${index}].sha256 differs from ${level.path}`);
      try {
        const actual = inspectModel(data);
        if (actual.lods !== 1)
          fail("MODEL_METRIC_MISMATCH", `levels[${index}] must be a single-level GLB`);
        if (actual.imageUris?.length)
          fail("MODEL_GLB_INVALID", `levels[${index}] images must be embedded`);
        if (manifest.source.kind !== "generated" && actual.clips.some((clip) => clip.generated))
          fail(
            "MODEL_CLIPS_MISMATCH",
            `levels[${index}] generated clips require generated-asset provenance`,
          );
        levels[index] = actual;
      } catch (error) {
        fail("MODEL_GLB_INVALID", `levels[${index}]: ${(error as Error).message}`);
      }
    }
  }
  const actualLods = fileLevels ? declared!.length : facts.lods;
  const sideMaxPx = validateSideImages(manifest, facts, profile, sources, fail);
  const metrics = ["triangles", "textureMaxPx", "materials", "bones", "lods"] as const;
  for (const metric of metrics) {
    const actual = metric === "lods" ? actualLods : facts[metric];
    // Side images count toward the declared metric; their budgets are checked per image above.
    const declaredActual = metric === "textureMaxPx" ? Math.max(actual, sideMaxPx) : actual;
    if (declaredActual !== manifest.output[metric])
      fail(
        "MODEL_METRIC_MISMATCH",
        `${metric}: declared ${manifest.output[metric]}, actual ${declaredActual}`,
      );
    if (actual > profile.limits[metric])
      fail(
        "MODEL_BUDGET_EXCEEDED",
        `default.${metric}: ${actual} exceeds ${profile.limits[metric]}`,
      );
  }
  if (declared)
    for (const [index, level] of declared.entries()) {
      if (levels[index] && levels[index]!.triangles !== level.triangles)
        fail(
          "MODEL_METRIC_MISMATCH",
          `levels[${index}].triangles: declared ${level.triangles}, actual ${levels[index]!.triangles}`,
        );
    }
  for (const tier of Object.keys(manifest.output.renditions ?? {}))
    if (!Object.hasOwn(profile.tiers ?? {}, tier))
      fail("MODEL_PROFILE_INVALID", `rendition names unknown tier ${tier}`);
  for (const [tier, limits] of Object.entries(profile.tiers ?? {})) {
    const renditions = manifest.output.renditions;
    const selections = renditions && Object.hasOwn(renditions, tier) ? renditions[tier]! : [0];
    for (const index of selections) {
      if (index >= actualLods) {
        fail("MODEL_METRIC_MISMATCH", `${tier} selects missing level ${index}`);
        continue;
      }
      const actual = levels[index];
      if (!actual) continue;
      for (const metric of metrics) {
        const value = metric === "lods" ? actualLods : actual[metric];
        if (value > limits[metric])
          fail(
            "MODEL_BUDGET_EXCEEDED",
            `${tier}.${metric}: ${value} exceeds ${limits[metric]}${index ? ` (level ${index})` : ""}`,
          );
      }
    }
  }
  if (
    facts.clips.length !== manifest.output.clips.length ||
    manifest.output.clips.some((clip) => {
      const actual = facts.clips.find((c) => c.name === clip.name);
      return (
        !actual ||
        Math.abs(actual.durationMs - clip.durationMs) > 0.001 ||
        actual.loop !== clip.loop ||
        actual.generated !== clip.generated
      );
    })
  )
    fail(
      "MODEL_CLIPS_MISMATCH",
      "clips must match GLB names, durationMs, loop and generated metadata",
    );
  // Decision: one micrometre tolerates float32 transform rounding while preserving metre-scale bounds.
  for (const edge of ["min", "max"] as const)
    if (
      facts.bounds[edge].some(
        (n, i) => Math.abs(n - (manifest.output.bounds[edge][i] as number)) > 1e-6,
      )
    )
      fail("MODEL_BOUNDS_MISMATCH", `${edge} differs from the default-scene bounds in metres`);
  if (
    facts.rig?.template !== manifest.output.rig?.template ||
    facts.rig?.sha256 !== manifest.output.rig?.sha256
  )
    fail("MODEL_RIG_MISMATCH", "rig must match asset.extras.rig identity");
  return problems;
}

/**
 * Checks the images beside the GLB against the manifest's declarations and the profile's texture
 * budgets, naming each image; returns the greatest side-image dimension.
 */
function validateSideImages(
  manifest: ModelAssetManifest,
  facts: ModelFacts,
  profile: ModelTargetProfile,
  sources: Readonly<Record<string, Uint8Array>>,
  fail: (code: string, detail: string) => void,
): number {
  const declared = modelSideImages(manifest.output);
  const fields = new Map<string, string>();
  for (const { field, image } of declared)
    if (!fields.has(image.path)) fields.set(image.path, field);
  const directory = posix.dirname(manifest.output.path);
  const used = new Set<string>();
  for (const uri of facts.imageUris ?? []) {
    const resolved = resolveSideImageUri(directory, uri);
    if (typeof resolved !== "string")
      fail("MODEL_SIDE_IMAGE_URI_INVALID", `${uri}: ${resolved.why}`);
    else if (!fields.has(resolved))
      fail("MODEL_SIDE_IMAGE_UNDECLARED", `${uri}: ${resolved} is not a declared side image`);
    else used.add(resolved);
  }
  const sizes = new Map<string, number>();
  for (const [path, field] of fields) {
    const image = `${field} ${path}`;
    if (!used.has(path)) fail("MODEL_SIDE_IMAGE_UNUSED", `${image}: no .glb image uses it`);
    const data = sources[path];
    if (!data) {
      fail("MODEL_SIDE_IMAGE_REQUIRED", `${image}: file is missing`);
      continue;
    }
    if (sha256Hex(data) !== declared.find((entry) => entry.image.path === path)!.image.sha256)
      fail("MODEL_SIDE_IMAGE_HASH_MISMATCH", `${image}: sha256 differs from the file`);
    const type = ImageUtils.getMimeType(data);
    let size: [number, number] | null = null;
    try {
      if (type === "image/png" || type === "image/jpeg") size = ImageUtils.getSize(data, type);
    } catch {}
    if (!size?.every((n) => Number.isInteger(n) && n > 0)) {
      fail("MODEL_SIDE_IMAGE_TYPE", `${image}: expected a PNG or JPEG image`);
      continue;
    }
    const maxPx = Math.max(...size);
    sizes.set(path, maxPx);
    if (maxPx > profile.limits.textureMaxPx)
      fail(
        "MODEL_SIDE_IMAGE_BUDGET_EXCEEDED",
        `${image}: default.textureMaxPx: ${maxPx} exceeds ${profile.limits.textureMaxPx}`,
      );
  }
  const imageTiers = manifest.output.tiers ?? {};
  for (const tier of Object.keys(imageTiers))
    if (!Object.hasOwn(profile.tiers ?? {}, tier))
      fail("MODEL_PROFILE_INVALID", `output.tiers names unknown tier ${tier}`);
  for (const [tier, limits] of Object.entries(profile.tiers ?? {})) {
    const listed = Object.hasOwn(imageTiers, tier);
    const drawn = new Set(
      declared
        .filter((entry) => entry.tier === (listed ? tier : undefined))
        .map((e) => e.image.path),
    );
    for (const path of drawn) {
      const maxPx = sizes.get(path);
      if (maxPx !== undefined && maxPx > limits.textureMaxPx)
        fail(
          "MODEL_SIDE_IMAGE_BUDGET_EXCEEDED",
          `${fields.get(path)} ${path}: ${tier}.textureMaxPx: ${maxPx} exceeds ${limits.textureMaxPx}`,
        );
    }
  }
  return Math.max(0, ...sizes.values());
}

/** Resolves a GLB image `uri` against the model's directory to a world-relative path. */
function resolveSideImageUri(directory: string, uri: string): string | { why: string } {
  let decoded: string;
  try {
    decoded = decodeURIComponent(uri).replaceAll("\\", "/");
  } catch {
    return { why: "not a valid relative uri" };
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(decoded) || decoded.startsWith("/"))
    return { why: "absolute uri" };
  const resolved = posix.normalize(posix.join(directory, decoded));
  return resolved === ".." ||
    resolved.startsWith("../") ||
    (directory !== "." && !resolved.startsWith(`${directory}/`))
    ? { why: `leaves the model's directory ${directory}` }
    : resolved;
}

/**
 * Maps each side-image `uri` of a validated GLB (its inspected `imageUris`) to its declared
 * world-relative path.
 */
export function sideImageUris(
  manifest: ModelAssetManifest,
  imageUris: readonly string[],
): Readonly<Record<string, string>> {
  const directory = posix.dirname(manifest.output.path);
  return Object.fromEntries(
    imageUris.flatMap((uri) => {
      const resolved = resolveSideImageUri(directory, uri);
      return typeof resolved === "string" ? [[uri, resolved]] : [];
    }),
  );
}
