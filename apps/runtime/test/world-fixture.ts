import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import type {
  ProvisioningArtifact,
  ProvisionWorldRequest,
  RuntimeAuthorizationContext,
  WorldBehaviorSource,
  WorldCommandRequest,
  WorldGenesisPort,
  WorldKernel,
  WorldPartitionRequest,
} from "@clockgrove/application";
import {
  allowDecision,
  denyDecision,
  provisionWorld,
  WORLD_COMMAND_ID_STREAM,
} from "@clockgrove/application";
import type { CommandEnvelope } from "@clockgrove/contracts";
import {
  decodeAttributionEnvelope,
  decodeOpaqueId,
  decodePrivacyCeiling,
} from "@clockgrove/contracts";
import type { LearnedCognition, WorldState } from "@clockgrove/domain";
import {
  canonicalBytes,
  createDeterministicIdSource,
  createScheduleQueue,
  DEFAULT_BELIEF_POLICY,
  DEFAULT_CONSOLIDATION_POLICY,
  executeWorldKernel,
  restoreNamedRandomState,
  type ScheduleQueue,
  serializeNamedRandomState,
  type WorldContinuation,
  type WorldKernelInput,
  type WorldScheduledPayload,
} from "@clockgrove/kernel";
import {
  type PostgreSqlClient,
  PostgreSqlConsolidationStore,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { createSimulatorPackPorts } from "@clockgrove/simulator";
import {
  buildWorldPack,
  decodeResource,
  encodeResource,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { readPackDirectory, sdkSource } from "../../../packages/simulator/cli/pack-source.js";
import { REPO_ROOT } from "../../../packages/simulator/cli/repo.js";
import { behaviorPackOf } from "../../../packages/simulator/src/genesis.js";
import {
  buildLampHallSource,
  EXPECTED_SEED_PROJECTION_HASHES,
  sha256Hex,
} from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import {
  psqlQuery,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { HyperdrivePostgreSqlClient } from "../src/hyperdrive-postgres.js";
import { seedProvisioningBirth as seedBirth } from "../src/workflows.js";

// Shared by the PostgreSQL integration tests: databases held across a file's tests, connections, the
// shipped and lamp packs as provisionable worlds, and the pure kernel model a Journal run must match.

export function fixtureConsolidation(client: PostgreSqlClient) {
  return {
    store: new PostgreSqlConsolidationStore(client),
    policy: DEFAULT_CONSOLIDATION_POLICY,
    beliefPolicy: DEFAULT_BELIEF_POLICY,
    decider: undefined,
  };
}

export interface DatabaseFixture {
  readonly tools: { readonly psql: string };
  readonly environment: Readonly<Record<string, string>>;
  /** The database's name on its server, which `environment.PGDATABASE` also names. */
  readonly database?: string;
}

export interface PackSource {
  readonly manifest: unknown;
  readonly resources: Readonly<Record<string, Uint8Array>>;
  readonly dependencyArtifacts: readonly unknown[];
}

const hashPorts = { sha256: sha256Hex };

export function connectionString(
  environment: Readonly<Record<string, string>>,
  database = environment.PGDATABASE!,
  role = "clockgrove_runtime",
): string {
  // Loopback mode (scripts/database/lib.mjs) listens on 127.0.0.1 with the run's password.
  if (environment.PGPASSWORD !== undefined) {
    const url = new URL(`postgres://${role}@127.0.0.1:${environment.PGPORT}/${database}`);
    url.password = environment.PGPASSWORD;
    url.searchParams.set("sslmode", "disable");
    return url.toString();
  }
  const url = new URL(`postgres://${role}@localhost/${database}`);
  url.searchParams.set("host", `\0${environment.PGHOST!.slice(1)}/.s.PGSQL.${environment.PGPORT}`);
  return url.toString();
}

/** A connection to `database` (the fixture's own database by default), as the runtime role by default. */
export function connect(
  environment: Readonly<Record<string, string>>,
  database = environment.PGDATABASE!,
  role = "clockgrove_runtime",
): HyperdrivePostgreSqlClient {
  return new HyperdrivePostgreSqlClient(connectionString(environment, database, role));
}

export async function withClient<T>(
  environment: Readonly<Record<string, string>>,
  operation: (client: HyperdrivePostgreSqlClient) => Promise<T>,
  database = environment.PGDATABASE!,
  role = "clockgrove_runtime",
): Promise<T> {
  const client = connect(environment, database, role);
  try {
    return await operation(client);
  } finally {
    await client.close();
  }
}

/** Admin SQL against `database`, trimmed. */
export function truthOf(
  fixture: DatabaseFixture,
  database = fixture.environment.PGDATABASE!,
): (sql: string) => Promise<string> {
  return async (sql) =>
    (await psqlQuery(fixture.tools, { ...fixture.environment, PGDATABASE: database }, sql)).trim();
}

/** Fail admission receipt insertion in this disposable database, then remove the fault. */
export async function withAdmissionInsertFailure<T>(
  sql: ReturnType<typeof truthOf>,
  operation: () => Promise<T>,
): Promise<T> {
  await sql(
    "CREATE FUNCTION clockgrove.fail_admission_test() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'admission failure' USING ERRCODE = 'XX998'; END $$; CREATE TRIGGER fail_admission_test BEFORE INSERT ON clockgrove.clock_admissions FOR EACH ROW EXECUTE FUNCTION clockgrove.fail_admission_test()",
  );
  try {
    return await operation();
  } finally {
    await sql(
      "DROP TRIGGER fail_admission_test ON clockgrove.clock_admissions; DROP FUNCTION clockgrove.fail_admission_test()",
    );
  }
}

/** A disposable cluster held open across a file's tests until `close`; `setup` runs once. */
export function holdCluster(
  setup: (fixture: DatabaseFixture) => Promise<void>,
): Promise<{ readonly fixture: DatabaseFixture; readonly close: () => Promise<void> }> {
  let ready!: (held: { fixture: DatabaseFixture; close: () => Promise<void> }) => void;
  const opened = new Promise<{ fixture: DatabaseFixture; close: () => Promise<void> }>(
    (resolve) => (ready = resolve),
  );
  const done: Promise<void> = withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await setup(fixture);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    ready({ fixture, close: () => (release(), done) });
    await held;
  });
  return Promise.race([
    opened,
    done.then(() => Promise.reject(new Error("database closed early"))),
  ]);
}

/**
 * Adapts the simulator's genesis seeding to the application's genesis port: it seeds whatever pack
 * it is given, counts calls through `onSeed` and reports the first `defects` calls as defects.
 */
export function genesisPort(
  options: { onSeed?: () => void; defects?: number } = {},
): WorldGenesisPort {
  let defects = options.defects ?? 0;
  return {
    async seed({ artifact, source }) {
      options.onSeed?.();
      if (defects === 0) return seedBirth(artifact, source as PackSource);
      defects -= 1;
      return {
        ok: false,
        refusal: { code: "MALFORMED_INPUT", path: "genesis", message: "injected defect" },
        defect: true,
      };
    },
  };
}

/** A pack source and the artifact it builds. */
export async function packArtifact(
  source: PackSource,
): Promise<{ source: PackSource; artifact: ProvisioningArtifact }> {
  const built = await buildWorldPack(source, createSimulatorPackPorts(hashPorts));
  if (!built.ok) throw new Error(`pack build failed: ${built.error.code}`);
  return { source, artifact: built.value.artifact };
}

/** A pack source as a provisionable world: its built artifact, genesis birth and behavior. */
export async function packWorld(source: PackSource) {
  const { artifact } = await packArtifact(source);
  const validated = await validateWorldPack(source, createSimulatorPackPorts(hashPorts));
  if (!validated.ok) throw new Error(`pack validation failed: ${validated.error.code}`);
  const seeded = await seedBirth(artifact, source);
  if (!seeded.ok)
    throw new Error(`seeding refused: ${seeded.refusal.code}: ${seeded.refusal.message}`);
  const { birth } = seeded;
  const genesis: WorldGenesisPort = { seed: async () => ({ ok: true, birth }) };
  return { source, artifact, birth, genesis, behavior: behaviorPackOf(validated.value, artifact) };
}

/** The lamp-hall fixture pack source at `version`, projecting to its committed hash unless overridden. */
export function lampSource(
  version = "1.0.0",
  expectedSeedProjectionHash?: string,
): Promise<PackSource> {
  return buildLampHallSource({
    version,
    expectedSeedProjectionHash:
      expectedSeedProjectionHash ?? EXPECTED_SEED_PROJECTION_HASHES[version] ?? "",
  });
}

/** A test-only pack: a shipped pack with some resources rewritten in memory. */
export function experimentalRainRule(version: number) {
  return {
    schemaVersion: 1,
    id: "fixture.on-choice",
    version,
    trigger: { kind: "schedule", everyMs: 1000n, offsetMs: 500n },
    condition: null,
    bindings: [],
    budget: { cooldownMs: 0n, maxDepth: 2, maxFanout: 1 },
    intents: [
      {
        commandType: "world.weather.set",
        commandVersion: 2,
        payload: {
          rainIntensity: { op: "literal", type: "integer", value: BigInt(version) * 1000n },
        },
      },
    ],
  };
}

interface PackVariant {
  readonly ecologyPolicy?: unknown;
  readonly additionalRuleVersions?: readonly number[];
  readonly structuralRelationships?: import("@clockgrove/domain").StructuralRelationshipCatalog;
  readonly extraComponents?: readonly { readonly type: string; readonly version: number }[];
  readonly successorRule?: string;
  readonly assets?: readonly { readonly id: string }[];
  /** The directory under `worlds/` it reads. */
  readonly base: string;
  /** Rewrites of decoded resources, by manifest path. */
  readonly rewrites: Readonly<Record<string, (resource: unknown) => unknown>>;
  readonly previewWeatherPolicy?: boolean;
  readonly capturedWeatherPolicy?: boolean;
  readonly northStarConsolidation?: boolean;
  /** A second, unplaced version of an existing actor resource. */
  readonly unplacedVersion?: {
    readonly source: string;
    readonly path: string;
    readonly version: number;
  };
  /** Override the base fixture's committed seed projection hash when a rewrite changes genesis. */
  readonly expectedSeedProjectionHash?: string;
}

// Four complete reference weather cycles later, the teacher can be an elder and the pupil a kit.
const teachingEpoch = 112n * 86_400_000n;
const teachingEpochOffset = teachingEpoch - 8_640_000_000n;
function teachingLife(resource: unknown, changes: Record<string, unknown>) {
  const { lifecycle, ...actor } = resource as { lifecycle: Record<string, unknown> };
  return { ...actor, lifecycle: { ...lifecycle, ...changes } };
}

const fundedPondPack = {
  base: "fixture/reference",
  assets: [{ id: "asset.pond-still" }],
  rewrites: {
    "policies/behavior.json": (resource) => {
      const behavior = resource as { policy: Record<string, unknown> };
      return {
        ...behavior,
        policy: { ...behavior.policy, previewSeedStock: { water: "fixture.household-water" } },
      };
    },
  },
} satisfies PackVariant;

const fundedDonorPack = {
  ...fundedPondPack,
  expectedSeedProjectionHash: "0d2dd3a950029e8674bee4a2102ac2a61d0abeee24b601e6f884b4fb4c67711c",
  rewrites: {
    ...fundedPondPack.rewrites,
    "actors/household-water.json": (actor) => ({
      ...(actor as object),
      placement: {
        space: { id: "fixture.neighborhood", version: 1 },
        coordinates: [15000n, 8000n],
      },
      overrides: [
        { type: "clockgrove.resource", version: 1, state: { kind: "water", quantity: 500 } },
      ],
    }),
  },
} satisfies PackVariant;

const PACK_VARIANTS: Readonly<Record<string, PackVariant>> = {
  "fixture/reference+local-gift": {
    expectedSeedProjectionHash: "27690d83bd8e981e72b649d96c9750193dd0c4460adac7a4f1c7234ef264cb22",
    base: "fixture/reference",
    rewrites: {
      "actors/household-water.json": (resource) => {
        const actor = resource as { placement: object };
        return {
          ...actor,
          placement: { ...actor.placement, space: { id: "fixture.neighborhood", version: 1 } },
        };
      },
      "policies/behavior.json": (resource) => {
        const behavior = resource as { policy: { processes: { id: string }[] } };
        const processes = behavior.policy.processes.map((process) =>
          process.id === "household-water-bowl"
            ? { ...process, principalId: "principal-caretaker" }
            : process,
        );
        return { ...behavior, policy: { ...behavior.policy, processes } };
      },
    },
  },
  "fixture/reference+personality": {
    base: "fixture/reference",
    expectedSeedProjectionHash: "dcf78dbd77b1c90393c49adc20a3cfb7edf0ae808ad8755db7be10d5ed279664",
    extraComponents: [{ type: "clockgrove.personality", version: 1 }],
    rewrites: Object.fromEntries(
      [
        ["keeper", "warm"],
        ["companion", "terse"],
      ].map(([actor, communicationStyle]) => [
        `actors/${actor}.json`,
        (resource: unknown) => ({
          ...(resource as object),
          overrides: [
            {
              type: "clockgrove.personality",
              version: 1,
              state: { traits: [], preferences: [], aversions: [], communicationStyle },
            },
          ],
        }),
      ]),
    ),
  },
  "fixture/reference+north-star": {
    base: "fixture/reference",
    rewrites: {
      "policies/behavior.json": (resource) => {
        const behavior = resource as { policy: Record<string, unknown> };
        return { ...behavior, policy: { ...behavior.policy, decisionIntervalMs: 120000n } };
      },
    },
    capturedWeatherPolicy: true,
  },
  "fixture/reference+preview-weather": {
    base: "fixture/reference",
    rewrites: {},
    previewWeatherPolicy: true,
  },
  "fixture/reference+structural": {
    base: "fixture/reference",
    expectedSeedProjectionHash: "47650762e487356cc95aeffb625cab13f776aecd7f825f79479f99cca29b728e",
    rewrites: {},
    structuralRelationships: {
      type: "clockgrove.structural-relationships",
      schemaVersion: 1,
      kinds: ["fixture.tends", "fixture.supplies"],
      relationships: [
        {
          id: "fixture.garden-keeper",
          kind: "fixture.tends",
          fromId: "fixture.keeper",
          toId: "fixture.herb",
        },
        {
          id: "fixture.store-delivery",
          kind: "fixture.supplies",
          fromId: "fixture.keeper",
          toId: "fixture.household-water",
        },
      ],
    },
  },
  "fixture/reference+containers": {
    base: "fixture/reference",
    rewrites: {},
    extraComponents: [{ type: "clockgrove.containment", version: 1 }],
  },
  "fixture/reference+successor": {
    base: "fixture/reference",
    rewrites: {},
    successorRule: "eldest-kin",
  },
  "fixture/reference+successor-disabled": {
    base: "fixture/reference",
    rewrites: {
      "policies/behavior.json": (resource) => {
        const behavior = resource as {
          policy: { lifecycle: { kinds: Record<string, unknown>[] } };
        };
        const lifecycle = behavior.policy.lifecycle;
        return {
          ...behavior,
          policy: {
            ...behavior.policy,
            lifecycle: {
              ...lifecycle,
              kinds: lifecycle.kinds.map((kind) => ({ ...kind, successorRule: null })),
            },
          },
        };
      },
    },
    successorRule: "eldest-kin",
  },
  "fixture/reference+pond-stock": fundedPondPack,
  "fixture/reference+pond-donor-choice": fundedDonorPack,
  "fixture/reference+pond-donor-cognition": {
    ...fundedDonorPack,
    expectedSeedProjectionHash: "26274d37c5b1d785fe56637748b3787135d2cef763071f87fef760fa3d6cf6c5",
    rewrites: {
      ...fundedDonorPack.rewrites,
      "cognition/learning.json": (resource) => ({
        ...(resource as object),
        entries: ["belief", "memory"].map((kind) => ({
          actorId: "fixture.keeper",
          targetObjectId: "fixture.household-water",
          kind,
          ref: `scripted:local-water-${kind}`,
          effectiveAt: 8640000000n,
          value: 1000,
        })),
      }),
    },
  },
  "fixture/reference+differential-perception": {
    base: "fixture/reference",
    rewrites: {
      "policies/perception.json": (resource) => {
        // The scenario's observer overlay is separate from the pack's ordinary cognition policy.
        const file = resolve(
          REPO_ROOT,
          "worlds/fixture/reference/scenarios/differential-perception.json",
        );
        const scenario = decodeResource(readFileSync(file), "scenario") as { perception: object };
        return { ...(resource as object), ...scenario.perception };
      },
    },
  },
  "policy-shadow": {
    base: "fixture/reference",
    rewrites: {
      "policies/belief.json": (resource) => ({
        ...(resource as object),
        policyShadowSampleBp: 10000,
      }),
    },
  },
  "fixture/reference+elder-and-kit": {
    base: "fixture/reference",
    expectedSeedProjectionHash: "779454e861c1567cee8ea8f9c9e957cf858795dfc2a4ab04724cc8cb3b62d098",
    rewrites: {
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
        epoch: teachingEpoch,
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
              state: { ...needs.state, integratedAt: teachingEpoch },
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
    },
  },
  "fixture/reference+initial-goals": {
    base: "fixture/reference",
    // This available version is not the keeper placed in the world.
    unplacedVersion: { source: "actors/keeper.json", path: "actors/keeper-spare.json", version: 2 },
    rewrites: {
      "actors/keeper.json": (actor) => ({
        ...(actor as Record<string, unknown>),
        initialGoals: "Find acorns before winter.",
      }),
      "actors/dependent.json": (actor) => ({
        ...(actor as Record<string, unknown>),
        initialGoals: "Look for shelter.",
      }),
    },
  },
  "fixture/reference+disclose-all": {
    base: "fixture/reference",
    rewrites: {
      "policies/disclosure.json": (resource) => ({
        ...(resource as Record<string, unknown>),
        actors: [],
      }),
    },
  },
  "fixture+fork-rule-cooldown": {
    base: "fixture",
    rewrites: {
      "rules/rain-fall.json": (resource) => {
        const { budget, ...rule } = resource as { budget: Record<string, unknown> };
        return { ...rule, budget: { ...budget, cooldownMs: 10n } };
      },
    },
  },
  "fixture/reference+experimental-rain": {
    base: "fixture/reference",
    rewrites: { "rules/on-choice.json": () => experimentalRainRule(1) },
    additionalRuleVersions: [2, 3],
  },
  "fixture/reference+scheduled-offer": {
    base: "fixture/reference",
    rewrites: {
      "rules/daily-offer.json": (rule) => ({
        ...(rule as Record<string, unknown>),
        condition: {
          op: "lt",
          left: { op: "literal", type: "integer", value: 8_640_000_010n },
          right: { op: "variable", name: "at" },
        },
      }),
    },
  },
  "fixture/reference+rule-cutoff": {
    base: "fixture/reference",
    rewrites: {
      "policies/clock.json": (r) => ({ ...(r as object), decisionIntervalMs: 1000n }),
      "policies/behavior.json": (resource) => {
        const behavior = resource as { policy: Record<string, unknown> };
        return { ...behavior, policy: { ...behavior.policy, decisionIntervalMs: 1000n } };
      },
    },
  },
  "fixture/reference+rule-fanout": {
    base: "fixture/reference",
    rewrites: {
      "rules/on-choice.json": (resource) => {
        const { budget, ...rule } = resource as { budget: Record<string, unknown> };
        return { ...rule, budget: { ...budget, cooldownMs: 0n } };
      },
    },
  },
  /**
   * Issue 630: the activations journey's needs-crossing claim on tens of events rather than a
   * 70-day world. One simulated day past the epoch carries the companion's hunger crossing (it
   * starts 500 under `urgentHunger`) and the companion's, dependent's and keeper's thirst
   * crossings (`urgentThirst` is one daily interval), and no dependent hunger crossing.
   */
  "fixture/reference+ecology-interventions": {
    base: "fixture/reference",
    ecologyPolicy: {
      type: "clockgrove.ecology-envelope-policy",
      schemaVersion: 1,
      windowMs: 15 * 86_400_000,
      measures: {
        population: { min: 0, max: 3 },
        foodAvailability: { min: 0, max: Number.MAX_SAFE_INTEGER },
        averageUnmetNeeds: { min: 0, max: 1000 },
        shelterUse: { min: 0, max: 10000 },
        eventVolume: { min: 0, max: 10 },
        modelCalls: { min: 0, max: Number.MAX_SAFE_INTEGER },
        dormantActivations: { min: 0, max: Number.MAX_SAFE_INTEGER },
        storageGrowth: { min: 0, max: Number.MAX_SAFE_INTEGER },
      },
      controls: {
        population: "fixture.on-choice",
        averageUnmetNeeds: "fixture.hunger-alarm",
        eventVolume: "fixture.storm-watch",
      },
    },
    rewrites: {
      "policies/behavior.json": (resource) => {
        const behavior = resource as { policy: Record<string, unknown> };
        return { ...behavior, policy: { ...behavior.policy, hungerPerInterval: 10000 } };
      },
    },
  },
  "fixture/reference+near-needs": {
    base: "fixture/reference",
    rewrites: {
      "actors/companion.json": (actor) => ({
        ...(actor as Record<string, unknown>),
        overrides: [
          {
            type: "clockgrove.needs",
            version: 1,
            state: {
              hunger: 6500,
              hungerRemainder: 0n,
              integratedAt: 8_640_000_000n,
              wetness: 0,
              wetnessRemainder: 0n,
            },
          },
        ],
      }),
      "policies/behavior.json": (resource) => {
        const { policy, ...rest } = resource as { policy: Record<string, unknown> };
        const wellbeing = policy.wellbeing as Record<string, unknown>;
        return { ...rest, policy: { ...policy, wellbeing: { ...wellbeing, urgentThirst: 100 } } };
      },
    },
    expectedSeedProjectionHash: "bee9827e619a1597211f257d11037ce769423956698911561a31b81d006d0329",
  },
};

export const northStarMinimumChoices = 3;
const elderNorthStar = PACK_VARIANTS["fixture/reference+elder-and-kit"]!;
(PACK_VARIANTS as Record<string, PackVariant>)["fixture/reference+north-star-learning"] = {
  ...elderNorthStar,
  expectedSeedProjectionHash: "d7954785b9264af903e9e65e4020ed654735800087ed0ca84226ad67e000891b",
  capturedWeatherPolicy: true,
  northStarConsolidation: true,
  rewrites: {
    ...elderNorthStar.rewrites,
    "policies/belief.json": (resource) => ({
      ...(resource as object),
      policyShadowSampleBp: 10000,
    }),
    // Fixture decision: begin 250 seconds before midnight so the lesson crosses a day boundary.
    "policies/clock.json": (resource) => ({
      ...(resource as object),
      epoch: teachingEpoch + 86150000n,
    }),
    "traits/needs.json": (resource) => {
      const aged = elderNorthStar.rewrites["traits/needs.json"]!(resource) as {
        components: Record<string, { state: Record<string, unknown> }>;
      };
      const needs = aged.components["clockgrove.needs"]!;
      return {
        ...aged,
        components: {
          ...aged.components,
          "clockgrove.needs": {
            ...needs,
            state: { ...needs.state, integratedAt: teachingEpoch + 86150000n },
          },
        },
      };
    },
    "cognition/learning.json": (resource) => {
      const aged = elderNorthStar.rewrites["cognition/learning.json"]!(resource) as {
        entries: { effectiveAt: bigint }[];
      };
      return {
        ...aged,
        entries: aged.entries.map((entry) => ({
          ...entry,
          effectiveAt: entry.effectiveAt + 86150000n,
        })),
      };
    },
  },
};

/** The directory under `worlds/` that pack `name` reads: a variant's base, otherwise the name itself. */
export function packDirectory(name: string): string {
  return PACK_VARIANTS[name]?.base ?? name;
}

async function variantSource(variant: PackVariant): Promise<PackSource> {
  const source = sdkSource(await readPackDirectory(resolve(REPO_ROOT, "worlds", variant.base)));
  const resources: Record<string, Uint8Array> = { ...source.resources };
  const digests = new Map<string, string>();
  for (const [path, rewrite] of Object.entries(variant.rewrites)) {
    const bytes = resources[path];
    if (bytes === undefined) throw new Error(`worlds/${variant.base} has no resource ${path}`);
    resources[path] = encodeResource(rewrite(decodeResource(bytes, path)));
    digests.set(path, await sha256Hex(resources[path]));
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
  if (variant.assets) manifest.assets = variant.assets;
  if (variant.extraComponents) {
    if (!Array.isArray(manifest.components))
      throw new Error("fixture pack requires a component list");
    manifest.components = [...manifest.components, ...variant.extraComponents];
  }
  if (variant.ecologyPolicy) {
    const path = "policies/ecology-envelopes.json";
    const bytes = encodeResource(variant.ecologyPolicy);
    resources[path] = bytes;
    if (!Array.isArray(manifest.policies)) throw new Error("fixture pack requires policies");
    manifest.policies = [
      ...manifest.policies,
      { id: "fixture.ecology", version: 1, path, sha256: await sha256Hex(bytes) },
    ];
  }
  if (variant.structuralRelationships) {
    const path = "policies/structural-relationships.json";
    const bytes = encodeResource(variant.structuralRelationships);
    resources[path] = bytes;
    if (!Array.isArray(manifest.policies)) throw new Error("fixture pack requires policies");
    manifest.policies = [
      ...manifest.policies,
      { id: "fixture.structural", version: 1, path, sha256: await sha256Hex(bytes) },
    ];
  }
  if (variant.successorRule) {
    const path = "policies/preview-successor.json";
    const bytes = encodeResource({
      type: "clockgrove.lifecycle-successor-policy",
      rule: variant.successorRule,
    });
    resources[path] = bytes;
    if (!Array.isArray(manifest.policies)) throw new Error("fixture pack requires policies");
    manifest.policies = [
      ...manifest.policies,
      { id: "fixture.preview-successor", version: 1, path, sha256: await sha256Hex(bytes) },
    ];
  }
  for (const version of variant.additionalRuleVersions ?? []) {
    const rule = experimentalRainRule(version);
    const path = `rules/on-choice-${version}.json`;
    const bytes = encodeResource(rule);
    resources[path] = bytes;
    if (!Array.isArray(manifest.rules)) throw new Error("fixture pack requires rules");
    manifest.rules = [
      ...manifest.rules,
      { id: rule.id, version, path, sha256: await sha256Hex(bytes) },
    ];
  }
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
      { id: "fixture.north-star-consolidation", version: 1, path, sha256: await sha256Hex(bytes) },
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
        sha256: await sha256Hex(bytes),
      },
    ];
    resources[path] = bytes;
  }
  if (variant.previewWeatherPolicy) {
    const path = "policies/preview-weather.json";
    const report = JSON.parse(
      readFileSync(
        resolve(REPO_ROOT, "apps/runtime/test/fixtures/ingestion/captured-rain.json"),
        "utf8",
      ),
    );
    const bytes = encodeResource({
      type: "clockgrove.external-observation-policy",
      schemaVersion: 1,
      adapterId: report.adapterId,
      adapterVersion: 1,
      sourceId: report.sourceId,
      principalId: "fixture.weather-reader",
      maxAgeMs: 3000,
      timeMapping: "pack-clock",
      previewCapture: { spaceId: "fixture.neighborhood", actorId: "fixture.keeper", report },
    });
    if (!Array.isArray(manifest.policies)) throw new Error("fixture pack requires a policy list");
    manifest.policies = [
      ...manifest.policies,
      { id: "fixture.preview-weather", version: 1, path, sha256: await sha256Hex(bytes) },
    ];
    resources[path] = bytes;
  }
  if (variant.unplacedVersion !== undefined) {
    const { path, version, source: originalPath } = variant.unplacedVersion;
    const original = source.resources[originalPath];
    if (original === undefined) throw new Error(`missing actor resource ${originalPath}`);
    const actor = decodeResource(original, originalPath) as Record<string, unknown>;
    delete actor.placement;
    const bytes = encodeResource(actor);
    resources[path] = bytes;
    if (!Array.isArray(manifest.actors)) throw new Error("fixture pack requires an actor list");
    manifest.actors = [
      ...manifest.actors,
      { id: actor.id, version, path, sha256: await sha256Hex(bytes) },
    ];
  }
  if (variant.expectedSeedProjectionHash !== undefined)
    manifest.expectedSeedProjectionHash = variant.expectedSeedProjectionHash;
  return { manifest, resources, dependencyArtifacts: [] };
}

/** A shipped pack name, test variant or absolute external pack directory with its behavior. */
export async function testWorld(name = "fixture") {
  const variant = PACK_VARIANTS[name];
  const world = await packWorld(
    name === "lamp-hall"
      ? await lampSource()
      : variant !== undefined
        ? await variantSource(variant)
        : (sdkSource(await readPackDirectory(resolve(REPO_ROOT, "worlds", name))) as PackSource),
  );
  if (world.behavior === null) throw new Error(`worlds/${name} has no behavior policy`);
  return { ...world, behavior: world.behavior };
}

export type TestWorld = Awaited<ReturnType<typeof testWorld>>;

/** A provisioned world's request scope: authorization, partition route and behavior. */
export interface ProvisionedPartition {
  readonly world: TestWorld;
  readonly authorization: RuntimeAuthorizationContext;
  readonly partition: WorldPartitionRequest;
  readonly behavior: WorldBehaviorSource;
}

/** The same authorized birth request used by direct and native Workflow integration fixtures. */
export function provisioningRequest(
  world: TestWorld,
  principal: string,
  caseId: string,
): ProvisionWorldRequest {
  return {
    authorization: {
      tenantId: decodeOpaqueId(world.birth.world.tenantId, "TenantId"),
      principalId: decodeOpaqueId(principal, "PrincipalId"),
      privacyCeiling: decodePrivacyCeiling({ version: 1, allowedCategories: ["public_scene"] }),
    },
    caseId,
    artifact: world.artifact,
    source: world.source,
  };
}

/**
 * Admits `principal` to the world's tenant and provisions the world, in `database`.
 */
export async function provisionTestWorld(
  fixture: DatabaseFixture,
  world: TestWorld,
  principal: string,
  database = fixture.environment.PGDATABASE!,
): Promise<ProvisionedPartition> {
  const { tenantId, worldId, timelineId, partitionId: worldPartition } = world.birth.world;
  await truthOf(
    fixture,
    database,
  )(
    `INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES ('${tenantId}', 'test') ON CONFLICT DO NOTHING;
     INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES ('${tenantId}', '${principal}') ON CONFLICT DO NOTHING`,
  );
  const request = provisioningRequest(world, principal, `case-${worldId}`);
  const { authorization } = request;
  await withClient(
    fixture.environment,
    (client) =>
      provisionWorld(request, {
        store: new PostgreSqlWorldProvisioningStore(client),
        genesis: world.genesis,
        decodeResource,
      }),
    database,
  );
  const spaceId = world.birth.spaces[0]!.spaceId;
  const partitionId = `${worldPartition}:${spaceId}`;
  return {
    world,
    authorization,
    partition: {
      authorization,
      target: {
        tenantId: authorization.tenantId,
        worldId: decodeOpaqueId(worldId, "WorldId"),
        timelineId: decodeOpaqueId(timelineId, "TimelineId"),
      },
      route: {
        partitionId: decodeOpaqueId(partitionId, "PartitionId"),
        spaceId: decodeOpaqueId(spaceId, "SpaceId"),
        streamId: decodeOpaqueId(`${partitionId}:stream`, "StreamId"),
      },
    },
    behavior: { behaviorFor: async () => world.behavior },
  };
}

/** A world command request under an allow decision, or a deny decision with `deny` as its reason. */
export function commandRequest(
  { authorization, partition }: ProvisionedPartition,
  command: CommandEnvelope<string, unknown>,
  options: { readonly bytes?: Uint8Array; readonly deny?: string } = {},
): WorldCommandRequest {
  const scope = {
    ...partition.target,
    commandId: command.commandId,
    attribution: command.attribution,
    inputs: {
      principalId: authorization.principalId,
      roles: [],
      grants: [],
      privacyCeiling: authorization.privacyCeiling,
    },
  };
  return {
    authorization,
    command,
    commandBytes: options.bytes ?? canonicalBytes(command),
    route: partition.route,
    authorityDecision:
      options.deny === undefined ? allowDecision(scope) : denyDecision(scope, options.deny),
  };
}

/** A client `world.advance` command; `expected` null sends no expected revision. */
export function advanceCommand(
  world: TestWorld,
  key: string,
  targetTime: bigint,
  expected: bigint | null,
  budget: Readonly<{ maxInputs: number; maxEvents: number }> = { maxInputs: 64, maxEvents: 256 },
): CommandEnvelope<string, unknown> {
  const { tenantId, worldId, timelineId } = world.birth.world;
  return {
    schemaVersion: 1,
    commandId: decodeOpaqueId(key, "CommandId"),
    type: "world.advance",
    target: { version: 1, tenantId, worldId, timelineId, kind: "world", id: worldId },
    expected: expected === null ? {} : { partitionRevision: expected },
    issuedAt: world.birth.clock.wallEpoch,
    context: { version: 1, correlationId: `correlation-${key}`, requestId: key },
    attribution: { effectiveActorId: "integration-test", causalRootActionId: `action-${key}` },
    payload: { schemaVersion: 1, targetTime, ...budget },
  } as unknown as CommandEnvelope<string, unknown>;
}

/** The pure model a Journal run must match: state, queue and random state after each kernel call. */
export interface KernelModel {
  state: WorldState;
  schedules: ScheduleQueue<WorldScheduledPayload>;
  random: string;
}

export function kernelModel(world: TestWorld): KernelModel {
  return {
    state: world.birth.state,
    schedules: createScheduleQueue(world.birth.schedules as ScheduleQueue<WorldScheduledPayload>),
    random: world.birth.randomState,
  };
}

/** One pure kernel call from the model, as the Journal makes it; the model advances. */
export function pureStep(
  world: TestWorld,
  model: KernelModel,
  command: CommandEnvelope<string, unknown>,
  origin: CommandEnvelope<string, unknown> = command,
  continuation?: WorldContinuation,
  learnedCognition?: LearnedCognition,
) {
  const outcome = executeWorldKernel({
    partition: {
      schemaVersion: 1,
      partitionId: model.state.partitionId,
      revision: model.state.revision,
      state: model.state,
    },
    input: { kind: "command", command: origin },
    simulationTime: model.state.simulationTime,
    attribution: decodeAttributionEnvelope({
      ...origin.attribution,
      authorityDecisionId: `authority:${origin.commandId}`,
    }),
    policies: {
      schemaVersion: 1,
      policyVersions: { routine: world.behavior.policy.version },
      policy: world.behavior.policy,
    },
    pack: {
      schemaVersion: 1,
      packId: world.behavior.packId,
      packVersion: world.behavior.packVersion,
      pack: world.behavior,
    },
    randomState: restoreNamedRandomState(model.random),
    ids: createDeterministicIdSource({
      commandId: origin.commandId,
      eventIndex: 0,
      randomStream: WORLD_COMMAND_ID_STREAM,
    }),
    schedules: model.schedules,
    ...(continuation === undefined ? {} : { continuation }),
    ...(learnedCognition === undefined ? {} : { learnedCognition }),
  } as unknown as WorldKernelInput);
  if (!outcome.ok)
    throw new Error(
      `pure kernel refused ${command.commandId}: ${outcome.error.code} ${outcome.error.path}`,
    );
  model.state = outcome.result.state;
  model.schedules = outcome.result.schedules;
  model.random = serializeNamedRandomState(outcome.result.updatedRandomState);
  return outcome.result;
}

/**
 * What a reader without `private_cognition` sees of a model state: the state without its actors'
 * scripted cognition (issue 483). The key is dropped here, not by `physicalWorldState`, so the
 * expected side of a test does not share the code under test.
 */
export function publicState(state: WorldState): WorldState {
  const { scriptedCognition: _private, ...physical } = state;
  return physical;
}

/** The state hash the runtime records: of the physical state, without private cognition. */
export const stateHash = (state: WorldState): Promise<string> =>
  sha256Hex(canonicalBytes(publicState(state)));

/** `receipts|decisions|events` of one command. */
export function commandCounts(
  truth: (sql: string) => Promise<string>,
  commandId: string,
): Promise<string> {
  return truth(
    `SELECT (SELECT count(*) FROM clockgrove.command_receipts WHERE command_id = '${commandId}') || '|' ||
            (SELECT count(*) FROM clockgrove.authority_decisions WHERE command_id = '${commandId}') || '|' ||
            (SELECT count(*) FROM clockgrove.events WHERE command_id = '${commandId}')`,
  );
}

/** A counting double around the pure kernel. */
export function countingKernel(): { kernel: WorldKernel; calls: () => number } {
  let calls = 0;
  return {
    kernel: (input) => {
      calls += 1;
      return executeWorldKernel(input);
    },
    calls: () => calls,
  };
}
