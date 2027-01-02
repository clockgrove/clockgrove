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
import type { LearnedCognition, ResidentNeed, WorldState } from "@clockgrove/domain";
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
  worldStateFingerprint,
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
import { afterEach, beforeEach } from "vitest";
import { readPackDirectory, sdkSource } from "../../../packages/simulator/cli/pack-source.js";
import { REPO_ROOT } from "../../../packages/simulator/cli/repo.js";
import { behaviorPackOf } from "../../../packages/simulator/src/genesis.js";
import {
  buildLampHallSource,
  EXPECTED_SEED_PROJECTION_HASHES,
  sha256Hex,
} from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import {
  currentDatabaseTestContext,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import {
  type FixtureVariant,
  rewriteFixture,
  showcaseVariant,
  teachingRewrites,
} from "../local/showcase.js";
import { HyperdrivePostgreSqlClient } from "../src/hyperdrive-postgres.js";
import { seedProvisioningBirth as seedBirth } from "../src/provisioning-birth.js";
import { adminSql } from "./admin-sql.js";
import { nativeQualificationContext } from "./world-owner/native-qualification-context.js";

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

type FailureLogReport = (() => Promise<void>) & { snapshot?: () => Promise<void> };

export interface DatabaseFixture {
  readonly tools: { readonly psql: string };
  readonly environment: Readonly<Record<string, string>>;
  /** The database's name on its server, which `environment.PGDATABASE` also names. */
  readonly database?: string;
  readonly captureFailureLog?: () => Promise<FailureLogReport>;
}

export interface PackSource {
  readonly manifest: unknown;
  readonly resources: Readonly<Record<string, Uint8Array>>;
  readonly dependencyArtifacts: readonly unknown[];
}

const hashPorts = { sha256: sha256Hex };

/** The longest activation budget period `actor_activation_policies.budget_period_ms` allows. */
const LONGEST_BUDGET_PERIOD_MS = 2_592_000_000;

/**
 * An activation `budgetPeriodMs` whose current window began under a second before `nowMs` and
 * lasts about 30 days. The model budget renews each wall-clock period (issue 358), hourly by
 * default, so a test that counts reservations or expects `budget_exhausted` across several wakes
 * configures this period first: no window ends mid-test (issue 1296). Windows start at multiples of
 * the period; with `windows = ceil(nowMs / longest)` (about 700) and `period = floor(nowMs /
 * windows)`, `nowMs` lies less than `windows` ms past window `windows`'s start.
 */
export const budgetPeriodStartingAt = (nowMs: number): number =>
  Math.floor(nowMs / Math.ceil(nowMs / LONGEST_BUDGET_PERIOD_MS));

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

/** Admin SQL against `database`, trimmed, as psql prints it: one in-process session per call. */
export function truthOf(
  fixture: Pick<DatabaseFixture, "environment">,
  database = fixture.environment.PGDATABASE!,
): (sql: string) => Promise<string> {
  return (sql) => adminSql({ ...fixture.environment, PGDATABASE: database }, sql);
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

const heldDatabases = new Set<DatabaseFixture>();
const testReports = new Map<DatabaseFixture, FailureLogReport>();
let inTest = false;

if (nativeQualificationContext.getStore() === undefined) {
  beforeEach(async () => {
    inTest = true;
    testReports.clear();
    for (const fixture of heldDatabases)
      if (fixture.captureFailureLog) testReports.set(fixture, await fixture.captureFailureLog());
  });

  afterEach(async (context) => {
    inTest = false;
    if (context.task.result?.state === "fail")
      for (const report of testReports.values()) await report();
    testReports.clear();
  });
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
    heldDatabases.add(fixture);
    // A fixture opened inside a test already has its own onTestFailed report.
    if (inTest && !currentDatabaseTestContext() && fixture.captureFailureLog)
      testReports.set(fixture, await fixture.captureFailureLog());
    ready({
      fixture,
      close: async () => {
        await testReports.get(fixture)?.snapshot?.();
        heldDatabases.delete(fixture);
        release();
        return done;
      },
    });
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

interface PackVariant extends FixtureVariant {
  readonly ecologyPolicy?: unknown;
  readonly additionalRuleVersions?: readonly number[];
  readonly northStarStormRules?: boolean;
  readonly structuralRelationships?: import("@clockgrove/domain").StructuralRelationshipCatalog;
  readonly extraComponents?: readonly { readonly type: string; readonly version: number }[];
  readonly successorRule?: string;
  readonly assets?: readonly { readonly id: string }[];
  readonly previewWeatherPolicy?: boolean;
  /** Actor resources added to the base pack's actor list. */
  readonly extraActors?: readonly { readonly id: string }[];
  /** A second, unplaced version of an existing actor resource. */
  readonly unplacedVersion?: {
    readonly source: string;
    readonly path: string;
    readonly version: number;
  };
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

/**
 * The pond-donor-choice pack's conception cadence: daily, not the reference pack's 15 days. Its
 * journey crosses the next check after a fork at day 100, so the check is 0.75 simulated days away
 * on both siblings, not 4.75 (each simulated day is about a second of kernel time per sibling).
 */
export const DONOR_CHOICE_CONCEPTION_INTERVAL_MS = 86_400_000n;

const fundedDonorPack = {
  ...fundedPondPack,
  expectedSeedProjectionHash: "00a53d93c9a9a12109a9c3b5dc42f7c7e6b1c57a2d9e8694410923671b454f7b",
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

/** The fixture soak's resident arrival days. */
export const SOAK_ARRIVAL_DAYS: readonly number[] = [100, 200, 300];

/** The arrival nook the fixture soak's day-`day` resident is created in. */
export const soakArrivalNook = (day: number) => `soak.nook-${day}`;

/**
 * One empty arrival nook per soak arrival. An actor's location must be a shelter and authoring
 * refuses creation into an occupied one, while the reference world's shelters fill with its
 * household. A shelter without a cover radius holds only an actor standing on its exact point, and
 * a nook declares no rain protection, so no actor seeks it. Each sits off every path anchor, edge
 * and object of the neighbourhood, so it is still free when its resident arrives. Each is also
 * within the behavior policy's 5000-unit perception range of a food source (the trash can at
 * trash-front, the den stash), because an arrival that perceives nothing only ever stays and starves.
 */
const soakArrivalNooks = SOAK_ARRIVAL_DAYS.map((day, index) => ({
  archetype: { id: "fixture.hollow-kind", version: 1 },
  capabilities: [],
  id: soakArrivalNook(day),
  overrides: [{ type: "clockgrove.shelter", version: 1, state: { rainProtection: 0 } }],
  placement: {
    space: { id: "fixture.neighborhood", version: 1 },
    coordinates: [
      [18500n, 10500n],
      [18500n, 5500n],
      [11000n, 25000n],
    ][index],
  },
  traits: [],
}));

const soakPack = {
  base: "fixture/reference",
  extraActors: soakArrivalNooks,
  expectedSeedProjectionHash: "41da3cd0748941d6cbd4b030e18a0912ecb9fedbcc483e5d90d64743f2c00ef1",
  rewrites: {},
} satisfies PackVariant;

const wantsRewrites: PackVariant["rewrites"] = {
  "actors/companion.json": (resource) => ({
    ...(resource as object),
    placement: {
      coordinates: [15000n, 9000n],
      space: { id: "fixture.neighborhood", version: 1 },
    },
  }),
  "policies/behavior.json": (resource) => {
    const behavior = resource as { policy: { utility: object } };
    const wants = [
      {
        actorId: "fixture.keeper",
        thingId: "fixture.snack-dish",
        want: "look",
        weight: 10000,
      },
    ];
    return {
      ...behavior,
      policy: { ...behavior.policy, utility: { ...behavior.policy.utility, wants } },
    };
  },
  "policies/relationship.json": (resource) => ({
    ...(resource as object),
    strangerTrust: 10000,
  }),
};

function tuneMeters(resource: unknown, tune: (meter: ResidentNeed) => ResidentNeed) {
  const trait = resource as { components: Record<string, { state: { meters: ResidentNeed[] } }> };
  const actor = trait.components["clockgrove.actor"]!;
  return {
    ...trait,
    components: {
      ...trait.components,
      "clockgrove.actor": {
        ...actor,
        state: { ...actor.state, meters: actor.state.meters.map(tune) },
      },
    },
  };
}

function earlyThirst(meter: ResidentNeed) {
  return meter.name === "thirst" ? { ...meter, urgent: 100, harm: 100 } : meter;
}

function localGift(kind: "water" | "ore"): PackVariant {
  const holder = (value: unknown) => {
    const actor = value as { components: { "clockgrove.resource": { state: object } } };
    const resource = actor.components["clockgrove.resource"];
    return {
      ...actor,
      components: {
        ...actor.components,
        "clockgrove.resource": { ...resource, state: { ...resource.state, kind } },
      },
    };
  };
  return {
    expectedSeedProjectionHash:
      kind === "ore"
        ? "c192d696d375d0bb353e721f76c32bf7c302a77e2e8ffdb2e826777021a2c146"
        : "321feff6d39fd5a824344131cb8b1d9c64d8718f3f7921083820c635d787784f",
    base: "fixture/reference",
    rewrites: {
      "archetypes/household-water.json": holder,
      "archetypes/water-source.json": holder,
      "actors/household-water.json": (resource) => {
        const actor = resource as { placement: object };
        return {
          ...actor,
          placement: { ...actor.placement, space: { id: "fixture.neighborhood", version: 1 } },
        };
      },
      "policies/behavior.json": (resource) => {
        const behavior = resource as {
          policy: { ecology: object; processes: { id: string; command: { payload: object } }[] };
        };
        const processes = behavior.policy.processes.map((process) =>
          process.id === "household-water-bowl"
            ? {
                ...process,
                principalId: "principal-caretaker",
                command: { ...process.command, payload: { ...process.command.payload, kind } },
              }
            : process,
        );
        const amounts = {
          schemaVersion: 1,
          kinds: [
            {
              kind: "ore",
              one: "nugget",
              many: "nuggets",
              mass: 20,
              splits: true,
              archetypeId: "fixture.water-source-kind@1",
            },
            {
              kind: "coin",
              one: "crown",
              many: "crowns",
              mass: 1,
              splits: true,
              archetypeId: "fixture.household-water-kind@1",
            },
          ],
        };
        return {
          ...behavior,
          policy: {
            ...behavior.policy,
            processes,
            ...(kind === "ore" && {
              amounts,
              ecology: { ...behavior.policy.ecology, waterHolders: [] },
            }),
          },
        };
      },
    },
  };
}

const PACK_VARIANTS: Readonly<Record<string, PackVariant>> = {
  // Its memories are named like minted IDs, one like the genesis command's own.
  "mirror-room+lookalikes": {
    expectedSeedProjectionHash: "3e72997ee606f1c64f7d376daceb64cafb636a563f1e20e5b791b62569016e37",
    base: "mirror-room",
    rewrites: {
      "cognition/witness.json": (resource) => {
        const seed = resource as { entries: object[] };
        const refs = ["scripted:commandid_09ed80771094de18", "scripted:eventid_0123456789abcdef"];
        return { ...seed, entries: refs.map((ref) => ({ ...seed.entries[0], ref })) };
      },
    },
  },
  "fixture+short-day": {
    expectedSeedProjectionHash: "14a31663d96f19d90401212e39708c86e5b69083169a42c165f5aa119bd19595",
    base: "fixture",
    rewrites: {
      "policies/behavior.json": (resource) => {
        const behavior = resource as { policy: { environment: object } };
        return {
          ...behavior,
          policy: {
            ...behavior.policy,
            environment: {
              ...behavior.policy.environment,
              dayLengthMs: 20000n,
              phases: [
                { name: "first-light", startMs: 0n, lightBand: "rose" },
                { name: "afterglow", startMs: 9000n, lightBand: "dim" },
              ],
              weatherSegments: [
                { durationMs: 12000n, rainIntensity: 0, temperatureBand: "warm" },
                { durationMs: 13000n, rainIntensity: 4500, temperatureBand: "cold" },
              ],
            },
          },
        };
      },
    },
  },
  // The keeper wants to see for itself where the snack dish is said to be, and trusts the companion,
  // who is near enough to say so.
  "fixture/reference+wants": {
    expectedSeedProjectionHash: "65b0664436c0176aba99832568a1f06430af7f2d4c3a617b847b7aa73e8904d2",
    base: "fixture/reference",
    rewrites: wantsRewrites,
  },
  // The keeper also supposes that a dish that feeds is kept wherever it is dry, and says all it holds.
  "fixture/reference+guesses": {
    expectedSeedProjectionHash: "65b0664436c0176aba99832568a1f06430af7f2d4c3a617b847b7aa73e8904d2",
    base: "fixture/reference",
    rewrites: {
      ...wantsRewrites,
      "policies/belief.json": (resource) => ({
        ...(resource as object),
        guesses: [
          {
            id: "kept-in-the-dry",
            actorIds: ["fixture.keeper"],
            when: [
              { relation: "relieves-hunger", subjectId: "fixture.snack-dish" },
              { relation: "shelters", subjectId: { any: "place" } },
            ],
            conclude: {
              relation: "is-at",
              subjectId: "fixture.snack-dish",
              placeId: { any: "place" },
            },
            confidence: 6000,
          },
        ],
      }),
      "policies/disclosure.json": (resource) => ({
        ...(resource as object),
        actors: [{ actorId: "fixture.keeper", withhold: [] }],
      }),
      "policies/relationship.json": (resource) => {
        const relationship = resource as { evidence: { presence: object } };
        const presence = { ...relationship.evidence.presence, trust: 0 };
        const evidence = { ...relationship.evidence, presence };
        return { ...relationship, evidence, strangerTrust: 10000 };
      },
    },
  },
  "fixture/reference+soak": soakPack,
  "fixture/reference+soak-learning-off": {
    ...soakPack,
    rewrites: {
      "policies/belief.json": (resource) => ({ ...(resource as object), learning: "off" }),
      "policies/relationship.json": (resource) => ({
        ...(resource as object),
        relationships: "off",
      }),
    },
  },
  "fixture/reference+local-gift": localGift("water"),
  "fixture/reference+ore-gift": localGift("ore"),
  "fixture/reference+north-star-learning": { ...showcaseVariant, northStarStormRules: true },
  "fixture/reference+personality": {
    base: "fixture/reference",
    expectedSeedProjectionHash: "19c5c55e1fd8ce48a0b51d43ae4859d7700b9c65fe0a036fdb5090dbc2c0df8b",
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
  // Issue 1754: 18 empty nooks (as the soak's) west of the porch, each nearer the keeper than the
  // cedar and further than the sky, the nth further than the (n-1)th, so the cedar is the first
  // entity of the keeper's 33 the 24-entity scene digest omits.
  "fixture/reference+crowded": {
    base: "fixture/reference",
    expectedSeedProjectionHash: "5c64d7777d8274c4f2d697a277c843850850f387ae5c6f4b5aa0877c0975b436",
    extraActors: Array.from({ length: 18 }, (_, index) => ({
      archetype: { id: "fixture.hollow-kind", version: 1 },
      capabilities: [],
      id: `crowd.nook-${String(index + 1).padStart(2, "0")}`,
      overrides: [{ type: "clockgrove.shelter", version: 1, state: { rainProtection: 0 } }],
      traits: [],
      placement: {
        space: { id: "fixture.neighborhood", version: 1 },
        coordinates: [4000n, 8000n + 400n * BigInt(index)],
      },
    })),
    rewrites: {},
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
    expectedSeedProjectionHash: "4b345f224d4459e8c64ccd530266b6dcc2a6059dd6432a88ce46c01a9a36759c",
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
  "fixture/reference+pond-donor-choice": {
    ...fundedDonorPack,
    rewrites: {
      ...fundedDonorPack.rewrites,
      "policies/behavior.json": (resource) => {
        const behavior = resource as {
          policy: { lifecycle: { kinds: { reproduction: object }[] } };
        };
        const { lifecycle } = behavior.policy;
        const kinds = lifecycle.kinds.map((kind) => ({
          ...kind,
          reproduction: {
            ...kind.reproduction,
            conceptionIntervalMs: DONOR_CHOICE_CONCEPTION_INTERVAL_MS,
          },
        }));
        return fundedDonorPack.rewrites["policies/behavior.json"]({
          ...behavior,
          policy: { ...behavior.policy, lifecycle: { ...lifecycle, kinds } },
        });
      },
    },
  },
  "fixture/reference+pond-donor-cognition": {
    ...fundedDonorPack,
    expectedSeedProjectionHash: "263178170bf1898f7ca9458cd3443bb3ad4c795c65542d4d6da22a434a17c07e",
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
  "fixture/reference+footsteps": {
    base: "fixture/reference",
    rewrites: {
      "policies/perception.json": (resource) => {
        const perception = resource as { policy: { modalities: object[] } };
        const { policy } = perception;
        return {
          ...perception,
          policy: {
            ...policy,
            modalities: [...policy.modalities, { modality: "sound", range: 20000 }],
          },
        };
      },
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
    expectedSeedProjectionHash: "328414a60de6d31480e76c5f9e77d76a5f63e9dbe4b866464c627ac9ce99edc5",
    rewrites: teachingRewrites(),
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
  "fixture/reference+ecology-interventions": {
    expectedSeedProjectionHash: "dced2bbe17be297e000727a4da6f560a134c789bc12fdff1f54d0a311a440b5b",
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
      "traits/needs.json": (resource) =>
        tuneMeters(resource, (meter) =>
          meter.name === "hunger" ? { ...meter, perInterval: 10000 } : meter,
        ),
    },
  },
  // The companion starts 500 below urgent hunger. Every resident reaches urgent thirst in one day.
  "fixture/reference+near-needs": {
    base: "fixture/reference",
    rewrites: {
      "traits/needs.json": (resource) => tuneMeters(resource, earlyThirst),
      "actors/companion.json": (actor) => {
        const path = "traits/needs.json";
        const resource = decodeResource(
          readFileSync(resolve(REPO_ROOT, "worlds/fixture/reference/resources", path)),
          path,
        );
        const trait = tuneMeters(resource, (meter) =>
          meter.name === "hunger" ? { ...meter, value: 6500 } : earlyThirst(meter),
        );
        return {
          ...(actor as Record<string, unknown>),
          overrides: [trait.components["clockgrove.actor"]],
        };
      },
    },
    expectedSeedProjectionHash: "3ed57d61a254db8c5ec0cb24c48f12ec4a625c361f9acbd05517a1ad1630f87e",
  },
};

export { northStarMinimumChoices } from "../local/showcase.js";

/** The directory under `worlds/` that pack `name` reads: a variant's base, otherwise the name itself. */
export function packDirectory(name: string): string {
  return name === "fixture+visitors" ||
    name === "fixture+characters" ||
    name === "fixture+orders" ||
    name === "fixture+perceptions" ||
    name === "fixture+recordings" ||
    name === "fixture+bell" ||
    name === "fixture+held" ||
    name === "fixture+acts" ||
    name === "fixture+irreversible"
    ? "fixture"
    : (PACK_VARIANTS[name]?.base ?? name);
}

async function variantSource(variant: PackVariant): Promise<PackSource> {
  const source = sdkSource(await readPackDirectory(resolve(REPO_ROOT, "worlds", variant.base)));
  const { resources, manifest } = rewriteFixture(source, variant);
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
  if (variant.northStarStormRules) {
    for (const name of ["rise", "fall"]) {
      const path = `rules/rain-${name}.json`;
      const bytes = readFileSync(resolve(REPO_ROOT, "worlds/fixture/resources", path));
      const rule = decodeResource(bytes, path) as { id: string; version: number };
      resources[path] = bytes;
      if (!Array.isArray(manifest.rules)) throw new Error("fixture pack requires rules");
      manifest.rules = [
        ...manifest.rules,
        { id: rule.id, version: rule.version, path, sha256: await sha256Hex(bytes) },
      ];
    }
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
  for (const actor of variant.extraActors ?? []) {
    const path = `actors/${actor.id}.json`;
    const bytes = encodeResource(actor);
    resources[path] = bytes;
    if (!Array.isArray(manifest.actors)) throw new Error("fixture pack requires an actor list");
    manifest.actors = [
      ...manifest.actors,
      { id: actor.id, version: 1, path, sha256: await sha256Hex(bytes) },
    ];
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
  return { manifest, resources, dependencyArtifacts: [] };
}

/** A shipped pack name, test variant or absolute external pack directory with its behavior. */
export async function testWorld(name = "fixture") {
  const variant = PACK_VARIANTS[name];
  const world = await packWorld(
    name === "fixture+visitors" ||
      name === "fixture+perceptions" ||
      name === "fixture+recordings" ||
      name === "fixture+irreversible"
      ? await (
          await import("../../../packages/simulator/test/fixtures/visitor-world.js")
        ).buildVisitorWorldSource(
          name === "fixture+perceptions" || name === "fixture+recordings",
          name === "fixture+irreversible",
          name === "fixture+recordings",
        )
      : name === "fixture+characters"
        ? await (await import("./characters-fixture.js")).charactersSource()
        : name === "fixture+orders"
          ? await (await import("./orders-fixture.js")).ordersSource()
          : name === "lamp-hall"
            ? await lampSource()
            : name === "fixture+bell"
              ? await (
                  await import("../../../packages/simulator/test/fixtures/visitor-world.js")
                ).buildBellWorldSource()
              : name === "fixture+held"
                ? await (
                    await import("../../../packages/simulator/test/fixtures/visitor-world.js")
                  ).buildHeldWorldSource()
                : name === "fixture+acts"
                  ? await (
                      await import("../../../packages/simulator/test/fixtures/visitor-world.js")
                    ).buildActsWorldSource()
                  : variant !== undefined
                    ? await variantSource(variant)
                    : (sdkSource(
                        await readPackDirectory(resolve(REPO_ROOT, "worlds", name)),
                      ) as PackSource),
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

/** The state hash the runtime records: the fingerprint of the physical state, without private cognition. */
export const stateHash = async (state: WorldState): Promise<string> =>
  worldStateFingerprint(publicState(state));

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

/** A record with its keys in one order: the order a stored answer's keys come back in says nothing. */
export function byKey(value: unknown): unknown {
  return typeof value !== "object" || value === null || Array.isArray(value)
    ? value
    : Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)));
}
