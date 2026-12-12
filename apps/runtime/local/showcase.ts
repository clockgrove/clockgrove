import { DEFAULT_CONSOLIDATION_POLICY, sha256Hex } from "@clockgrove/kernel";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import type { SdkSource } from "../../../packages/simulator/cli/pack-source.js";

export interface FixtureVariant {
  readonly base: string;
  readonly rewrites: Readonly<Record<string, (resource: unknown) => unknown>>;
  readonly capturedWeatherPolicy?: boolean;
  readonly northStarConsolidation?: boolean;
  readonly expectedSeedProjectionHash?: string;
}

// Four complete reference weather cycles later, the teacher can be an elder and the pupil a kit.
const teachingEpoch = 112n * 86_400_000n;
function teachingLife(resource: unknown, changes: Record<string, unknown>) {
  const { lifecycle, ...actor } = resource as { lifecycle: Record<string, unknown> };
  return { ...actor, lifecycle: { ...lifecycle, ...changes } };
}

export function teachingRewrites(epoch = teachingEpoch): FixtureVariant["rewrites"] {
  const teachingEpochOffset = epoch - 8_640_000_000n;
  return {
    "actors/companion.json": (actor) => teachingLife(actor, { bornAt: 0n }),
    "actors/keeper.json": (actor) =>
      teachingLife(actor, {
        bornAt: 92n * 86_400_000n,
        generation: 1,
        parentIds: ["fixture.companion"],
      }),
    // The kit cannot also be the seeded Dependent's parent.
    "actors/dependent.json": (actor) => teachingLife(actor, { parentIds: ["fixture.companion"] }),
    "policies/clock.json": (clock) => ({
      ...(clock as Record<string, unknown>),
      epoch,
    }),
    "traits/needs.json": (resource) => {
      const trait = resource as {
        components: Record<string, { state: Record<string, unknown> }>;
      };
      const needs = trait.components["clockgrove.needs"]!;
      return {
        ...trait,
        components: {
          ...trait.components,
          "clockgrove.needs": {
            ...needs,
            state: { ...needs.state, integratedAt: epoch },
          },
        },
      };
    },
    // Keep the supplied cues at the same ages relative to the start of the experiment.
    "cognition/learning.json": (resource) => {
      const seed = resource as { entries: { effectiveAt: bigint }[] };
      return {
        ...seed,
        entries: seed.entries.map((entry) => ({
          ...entry,
          effectiveAt: entry.effectiveAt + teachingEpochOffset,
        })),
      };
    },
  };
}

export const northStarMinimumChoices = 3;
export const showcaseVariant: FixtureVariant = {
  base: "fixture/reference",
  expectedSeedProjectionHash: "d7954785b9264af903e9e65e4020ed654735800087ed0ca84226ad67e000891b",
  capturedWeatherPolicy: true,
  northStarConsolidation: true,
  rewrites: {
    // Begin 250 seconds before midnight so the lesson crosses a day boundary.
    ...teachingRewrites(teachingEpoch + 86150000n),
    "policies/perception.json": (resource) => {
      const perception = resource as {
        policy: { modalities: { modality: string; range: number }[] };
      };
      const sight = perception.policy.modalities.find((entry) => entry.modality === "sight")!;
      return {
        ...perception,
        modalities: { "social.taught": "sound" },
        policy: {
          ...perception.policy,
          attention: [{ observerId: "fixture.keeper", modality: "sight" }],
          modalities: [...perception.policy.modalities, { ...sight, modality: "sound" }],
        },
      };
    },
    "policies/belief.json": (resource) => ({
      ...(resource as object),
      policyShadowSampleBp: 10000,
    }),
  },
};

/** Apply the fixture's authored changes before seeding, without changing the pack on disk. */
export function rewriteFixture(source: SdkSource, variant: FixtureVariant) {
  const resources: Record<string, Uint8Array> = { ...source.resources };
  const digests = new Map<string, string>();
  for (const [path, rewrite] of Object.entries(variant.rewrites)) {
    const bytes = resources[path];
    if (bytes === undefined) throw new Error(`worlds/${variant.base} has no resource ${path}`);
    resources[path] = encodeResource(rewrite(decodeResource(bytes, path)));
    digests.set(path, sha256Hex(resources[path]));
  }
  const manifest = Object.fromEntries(
    Object.entries(source.manifest as Record<string, unknown>).map(([key, value]) => [
      key,
      Array.isArray(value)
        ? value.map((entry) => {
            const path = (entry as { path?: unknown }).path;
            const sha256 = typeof path === "string" ? digests.get(path) : undefined;
            return sha256 === undefined ? entry : { ...(entry as object), sha256 };
          })
        : value,
    ]),
  );
  if (variant.northStarConsolidation) {
    const { policyVersion: _, consolidation: _enabled, ...defaults } = DEFAULT_CONSOLIDATION_POLICY;
    const path = "policies/north-star-consolidation.json";
    // Fixture decision: retain the two-minute lesson, then prove aging in one bounded advance.
    const bytes = encodeResource({
      ...defaults,
      type: "clockgrove.consolidation-policy",
      schemaVersion: 1,
      consolidation: "on",
      distillationMinimumChoices: northStarMinimumChoices,
      cadenceMs: 600000,
      accessibilityHorizonMs: 600000,
      // Keep meals (5) and testimony (6) while aging routine shelter arrivals (4).
      salienceFloor: DEFAULT_CONSOLIDATION_POLICY.salienceFloor,
    });
    resources[path] = bytes;
    if (!Array.isArray(manifest.policies)) throw new Error("fixture pack requires policies");
    manifest.policies = [
      ...manifest.policies,
      { id: "fixture.north-star-consolidation", version: 1, path, sha256: sha256Hex(bytes) },
    ];
  }
  if (variant.capturedWeatherPolicy) {
    const path = "policies/captured-weather.json";
    const bytes = encodeResource({
      type: "clockgrove.external-observation-policy",
      schemaVersion: 1,
      adapterId: "fixture.weather-capture",
      adapterVersion: 1,
      sourceId: "fixture.weather-mast",
      principalId: "principal-runtime",
      maxAgeMs: 3000,
      timeMapping: "pack-clock",
    });
    if (!Array.isArray(manifest.policies)) throw new Error("fixture pack requires policies");
    manifest.policies = [
      ...manifest.policies,
      {
        id: "fixture.captured-weather",
        version: 1,
        path,
        sha256: sha256Hex(bytes),
      },
    ];
    resources[path] = bytes;
  }
  if (variant.expectedSeedProjectionHash !== undefined)
    manifest.expectedSeedProjectionHash = variant.expectedSeedProjectionHash;
  return { manifest, resources, dependencyArtifacts: source.dependencyArtifacts };
}
