// test-tier: 0
// test-seconds: 3
// test-claim: A living carrier moves its consenting party in one timed event or nobody, and tips to block a way.
import { decodeCanonicalNode, decodeOpaqueId } from "@clockgrove/contracts";
import { reduceWorldEvent, visitorKey, type WorldEvent, type WorldState } from "@clockgrove/domain";
import {
  createDeterministicIdSource,
  createWorldSchedules,
  decideDamage,
  emptyVisitorSenses,
  initializeNamedRandomStreams,
  serializeNamedRandomState,
  visitorsOf,
  withDamage,
} from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  behaviorPackOf,
  createSimulatorPackPorts,
  seedGenesis,
} from "../../simulator/src/index.js";
import { sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import { lighthouseSource, pinVisitorSeed } from "../../simulator/test/fixtures/winnability.js";
import {
  buildWorldPack,
  decodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "../../world-pack-sdk/src/index.js";
import {
  changesWorld,
  createTimelineClockPolicy,
  decodeStoredPartitionDocument,
  executeWorldCommand,
  LivePartition,
  replayVisitorEvent,
  type TimelineClockPolicy,
  visitorsJudged,
  type WorldCommandAppend,
} from "../src/index.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

const cart = decodeOpaqueId("beacon.chest", "ObjectId");
const load = decodeOpaqueId("beacon.axe-01", "ObjectId");
const hammer = decodeOpaqueId("beacon.hammer", "ObjectId");
const ports = { sha256: sha256Hex };
const packPorts = createSimulatorPackPorts(ports);

async function road(propulsion: string, softCrew?: number) {
  const source = await lighthouseSource((policy) => ({
    ...policy,
    carrying: true,

    spaces: policy.spaces.map(({ denyEntry: _closed, ...space }) => ({
      ...space,
      exits: [
        ...space.exits,
        ...(space.id === "beacon.tower" ? [{ name: "out", to: "beacon.store" }] : []),
      ].map((exit) => ({ ...exit, way: { width: "wide" } })),
    })),
    mobility: {
      ...policy.mobility!,
      archetypes: [
        { id: "beacon.glass-kind", mobility: "world" },
        ...policy.mobility!.archetypes.map((kind) =>
          kind.id === "beacon.chest-kind" ? { ...kind, mobility: "world" } : kind,
        ),
      ],
    },
  }));
  source.manifest.facts = [
    [load, "mass", 2000],
    [cart, "bears", 215000],
    [cart, "mass", 40000],
    [cart, "material", "oak"],
    ...(softCrew ? [] : [[cart, "moves", "rolled"]]),
    [cart, "people", softCrew ?? (propulsion === "pull" ? 4 : 1)],
    [cart, "propulsion", propulsion],
    [cart, "riderMass", 70000],
    [cart, "runsOn", ["road"]],

    ["beacon.gallery", "ground", "road"],
    ["beacon.glass", "mass", 200],
    ...(softCrew ? [["beacon.hall", "footing", "soft"]] : []),
    ["beacon.hall", "ground", "road"],
    [hammer, "mass", 3000],
    [hammer, "material", "iron"],
    ["beacon.store", "ground", "sea"],
    ["beacon.tower", "ground", "road"],
  ].map(([subject, fact, value]) => ({ subject, fact, value, status: "confirmed" }));
  await pinVisitorSeed(source);
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  const facts = validated.value.facts!;
  const { spaces } = validated.value;
  const declared = behaviorPackOf(validated.value, seeded.value.bundle.artifact)!;
  const ownership = {
    schemaVersion: 1 as const,
    belongings: [
      {
        objectId: cart,
        owner: {
          kind: "persona" as const,
          personaId: decodeOpaqueId(
            !softCrew && propulsion === "pull" ? "bo" : "ada",
            "WorldPersonaId",
          ),
        },
      },
    ],
  };
  const pack = { ...declared, policy: { ...declared.policy, ownership } };
  const path = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  const random = initializeNamedRandomStreams({ version: 1, seed: "hall" }, []);
  const { scriptedCognition: _private, ...born } = seeded.value.bundle.state;
  let state: WorldState = born;
  let acts = 0;
  let warning: { commandId: string; actHash: string } | undefined;

  async function act(
    persona: string,
    type: string,
    payload: object,
    clockPolicy?: TimelineClockPolicy,
  ) {
    const identity = {
      principalId: `${persona}-player`,
      worldMembershipId: `${persona}-member`,
      personaId: persona,
    };
    acts += 1;
    const request = fixtureRequest(
      {
        ...FIXTURE_SCOPE,
        tenantId: state.tenantId,
        worldId: state.worldId,
        timelineId: state.timelineId,
        partitionId: state.partitionId,
        spaceId: "beacon.hall",
        principalId: identity.principalId,
      },
      `act-${acts}`,
      [],
    );
    const caller = { callerKind: "person", authentication: { method: "issuer-token" } };
    let append!: WorldCommandAppend;
    const document = {
      state,
      randomState: serializeNamedRandomState(random),
      schedules: createWorldSchedules(
        state,
        pack,
        createDeterministicIdSource({
          commandId: decodeOpaqueId("seed", "CommandId"),
          eventIndex: 0,
          randomStream: "world",
        }),
      ),
    };
    await executeWorldCommand(
      {
        ...request,
        authorization: { ...request.authorization, ...caller },
        authorityDecision: {
          ...request.authorityDecision,
          inputs: {
            ...request.authorityDecision.inputs,
            ...caller,
            ...identity,
            grants: ["runtime:world-command"],
          },
        },
        command: {
          ...request.command,
          schemaVersion: 1,
          type,
          expected: { partitionRevision: state.revision },
          attribution: {
            ...request.command.attribution,
            ...identity,
            effectiveActorId: persona,
          },
          payload: { schemaVersion: 1, ...payload },
        },
      } as never,
      {
        visitors: {
          policy,
          contentHash: pack.contentHash,
          spaceDefinitions: spaces,
          facts,
        },

        behavior: {
          behaviorFor: async () => pack,
          spacesFor: async () => spaces,
          visitorFactsFor: async () => facts,
          visitorPolicyFor: async () => policy,
        },
        journal: {
          async executeWorldCommand(_: unknown, step: (locked: never) => WorldCommandAppend) {
            const bodies = (state.visitors ?? []).filter(({ spaceId }) => spaceId !== null);
            const live = new LivePartition(document as never);
            const anchor = bodies.find(({ personaId }) => personaId === persona)?.spaceId ?? null;
            const command = {
              type,
              payload,
              attribution: identity,
            } as never;
            const led = visitorsJudged(command, state.lifts, visitorsOf(state));
            append = step({
              clockPolicy,
              document,
              live,
              schedules: document.schedules,
              coveredHeadSequence: 0n,
              revision: state.revision,
              packContentHash: pack.contentHash,
              visitorAnchor: anchor,
              warningActHash:
                warning &&
                "confirmCommandId" in payload &&
                payload.confirmCommandId === warning.commandId
                  ? warning.actHash
                  : undefined,
              visitorSenses: emptyVisitorSenses,
              visitorListeners: bodies,
              visitorRoles: Object.fromEntries(led.map((body) => [visitorKey(body), []])),
              holdings: {
                possessions: state.entities.flatMap(({ objectId, heldBy }) =>
                  heldBy ? [{ objectId, holder: heldBy }] : [],
                ),
                presentPersonas: bodies.flatMap(({ personaId, spaceId }) =>
                  spaceId === anchor && personaId !== persona ? [personaId] : [],
                ),
              },
            } as never);
            expect(live.steps()?.materialized ?? 0).toBe(0);
            return { value: append.stableResult, events: [], projectionDelta: null };
          },
        },
      } as never,
    );
    // The journal alone gives the state the act left.
    const replayed = append.events.reduce((at, event) => {
      if (changesWorld(event.type)) return replayVisitorEvent(at, event);
      const { kernelEvent } = (event.payload ?? {}) as { kernelEvent?: never };
      if (!kernelEvent) return at;
      return reduceWorldEvent(at, decodeCanonicalNode(kernelEvent) as WorldEvent);
    }, state);
    if (append.state) {
      state = decodeStoredPartitionDocument(append.state).state;
      expect(replayed).toEqual(state);
    }
    const result = append.stableResult as {
      refusal?: { code: string; reason: string; actHash?: string };
    };
    const { commandId } = request.command;
    warning = result.refusal?.actHash ? { commandId, actHash: result.refusal.actHash } : undefined;
    return {
      commandId,
      clock: append.clockPolicy,
      code: result.refusal?.code,
      types: append.events.map((event) => event.type),
    };
  }
  return {
    act,
    state: () => state,
    map: { ...policy, spaceDefinitions: spaces, facts, ownership, consent: true as const },
  };
}

it("draws a loaded cart through three places and tips it to block the fourth", async () => {
  const { act, state, map } = await road("pull");
  const crew = ["ada", "bo", "cal", "dee"];
  const hand = (who: string, kind: string, objectId: string, more: object = {}) =>
    act(who, "visitor.mobility", { action: { kind, objectId, ...more } });
  const say = (who: string, kind: string, more: object = {}) =>
    act(who, "visitor.commons", { action: { kind, ...more } });
  const thing = (id: string) => state().entities.find((e) => e.objectId === id);
  for (const who of crew) expect((await act(who, "visitor.join", {})).code).toBeUndefined();
  expect((await hand("bo", "pickup", cart)).code).toBe("too-much");
  expect((await hand("bo", "placeInContainer", load, { containerId: cart })).code).toBeUndefined();
  expect((await hand("bo", "pickup", hammer)).code).toBeUndefined();
  await hand("cal", "pickup", "beacon.glass");
  for (const personId of crew.slice(1)) {
    expect((await say("ada", "lift", { objectId: cart, personId })).code).toBeUndefined();
    expect(
      (await say(personId, "accept", { objectId: cart, personId: "ada", help: "lift" })).code,
    ).toBeUndefined();
  }
  const move = (exit: string) => act("ada", "visitor.move", { exit });
  const before = state();
  expect((await move("north")).code).toBe("too-much");
  expect(state()).toEqual(before);
  const drop = await hand("cal", "drop", "beacon.glass");
  expect(drop.code).toBe("confirmation-required");
  expect(drop.types).toEqual([]);
  expect(state()).toEqual(before);
  expect(
    (
      await act("cal", "visitor.mobility", {
        action: { kind: "drop", objectId: "beacon.glass" },
        confirmCommandId: drop.commandId,
      })
    ).code,
  ).toBeUndefined();
  const chair = "beacon.chair";
  await hand("dee", "pickup", chair);
  expect((await move("north")).code).toBe("space-only");
  expect(thing(cart)?.spaceId).toBe("beacon.hall");
  await hand("dee", "drop", chair);
  for (const [exit, place] of [
    ["north", "beacon.gallery"],
    ["up", "beacon.tower"],
  ] as const) {
    const start = state().simulationTime;
    const clock = createTimelineClockPolicy(
      {
        epoch: start,
        wallEpoch: "1970-01-01T00:00:00.000Z",
        simulationMillisecondsPerWallMillisecond: 1,
        decisionIntervalMs: 100n,
        time: "play",
      },
      start,
      0n,
    );
    const result = await act(
      "ada",
      "visitor.move",
      { exit },
      { ...clock, shared: { start, busy: [] } },
    );
    expect(result.types).toEqual(["lift.carried", "ClockPolicyChanged"]);
    expect(result.clock?.shared?.busy).toEqual(
      crew.map((personaId) => ({ personaId, until: start + 60000n })),
    );
    expect(state().visitors?.map((body) => body.spaceId)).toEqual(crew.map(() => place));
    expect(thing(cart)?.spaceId).toBe(place);
    expect(thing(hammer)?.spaceId).toBe(place);
    expect(thing(load)).toMatchObject({ spaceId: place, containment: { containerId: cart } });
  }
  expect((await move("out")).code).toBe("no-footing");
  await say("ada", "let-go");

  const tip = (who: string) => act(who, "visitor.brace", { objectId: cart, exit: "out" });
  expect((await tip("cal")).code).toBe("not-yours");
  expect((await tip("bo")).code).toBeUndefined();
  expect((await move("out")).code).toBe("fastened");
  expect(state().fastenings?.braces).toEqual([
    { objectId: cart, spaceId: "beacon.tower", exit: "out" },
  ]);
  const visitor = {
    personaId: decodeOpaqueId("bo", "WorldPersonaId"),
    spaceId: decodeOpaqueId("beacon.tower", "SpaceId"),
    senses: emptyVisitorSenses,
    roles: [],
    presentPersonas: [],
  };
  const possessions = [
    { objectId: hammer, holder: { kind: "persona" as const, personaId: visitor.personaId } },
  ];
  let broken = state();
  for (const cause of ["first", "second"]) {
    const hit = decideDamage(
      withDamage(map, broken),
      { state: broken, possessions },
      visitor,
      { kind: "hit", toolId: hammer, targetId: cart },
      decodeOpaqueId(cause, "EventId"),
    );
    if (!hit.ok) throw Error(hit.reason);
    broken = hit.state;
  }
  expect(broken.entities.some((e) => e.objectId === cart)).toBe(false);
  expect(
    broken.entities.find((e) => e.objectId === load)?.containment?.containerId,
  ).toBeUndefined();
  expect(broken.fastenings?.braces ?? []).toEqual([]);
});

it.each(["row", "ride", "drive"])("lets a solo operator %s and leave the carrier", async (kind) => {
  const { act, state } = await road(kind);
  await act("ada", "visitor.join", {});
  const hand = (kind: string, objectId: string) =>
    act("ada", "visitor.mobility", { action: { kind, objectId } });
  await hand("pickup", cart);
  expect((await act("ada", "visitor.move", { exit: "east" })).code).toBe("no-footing");
  await act("ada", "visitor.move", { exit: "north" });
  await hand("drop", cart);
  await act("ada", "visitor.move", { exit: "south" });
  expect(state().visitors?.[0]?.spaceId).toBe("beacon.hall");
  expect(state().entities.find((e) => e.objectId === cart)?.spaceId).toBe("beacon.gallery");
});

it.each([
  ["ride", 1],
  ["row", 2],
  ["drive", 2],
  ["pull", 2],
] as const)("preserves a walker's trail unless the operator walks (%s)", async (kind, crew) => {
  const { act, state } = await road(kind, crew);
  await act("ada", "visitor.join", {});
  for (const exit of ["north", "south"])
    expect((await act("ada", "visitor.move", { exit })).code).toBeUndefined();
  const before = state().footprints;
  expect(before).toMatchObject([{ spaceId: "beacon.hall", direction: "from", exit: "north" }]);
  if (crew === 1) {
    await act("ada", "visitor.mobility", { action: { kind: "pickup", objectId: cart } });
  } else {
    await act("bo", "visitor.join", {});
    await act("ada", "visitor.commons", {
      action: { kind: "lift", objectId: cart, personId: "bo" },
    });
    await act("bo", "visitor.commons", {
      action: { kind: "accept", objectId: cart, personId: "ada", help: "lift" },
    });
  }
  expect((await act("ada", "visitor.move", { exit: "north" })).code).toBeUndefined();
  expect(state().entities.find((e) => e.objectId === cart)?.spaceId).toBe("beacon.gallery");
  if (kind === "pull")
    expect(state().footprints).toMatchObject([
      { spaceId: "beacon.hall", direction: "toward", exit: "north" },
    ]);
  else expect(state().footprints).toEqual(before);
});
