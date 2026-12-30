// test-tier: 0
// test-seconds: 0.4
// test-claim: World time carries a pursuer along perceived clues, with cover, causes and exact replay.

import { decodeCanonicalNode, type PrincipalId, type WorldPersonaId } from "@clockgrove/contracts";
import { createWorldState, reduceWorldEvent, type WorldEvent } from "@clockgrove/domain";
import {
  createDeterministicIdSource,
  createWorldSchedules,
  initializeNamedRandomStreams,
  pursuitSignals,
  sensesOf,
  serializeNamedRandomState,
  visitorsOf,
} from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  changesWorld,
  decodeStoredPartitionDocument,
  executeWorldCommand,
  LivePartition,
  replayVisitorEvent,
  type WorldCommandAppend,
} from "../src/index.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

const label = (id: string, more: object = {}) => ({ id, name: id, description: id, ...more });
const ROOMS = ["hall", "road", "mill"];
const policy = {
  entrySpaceId: "hall",
  spaces: [
    label("hall", { lights: ["road"], exits: [{ name: "out", to: "road" }] }),
    label("road", {
      exits: [
        { name: "in", to: "hall" },
        { name: "east", to: "mill" },
      ],
    }),
    label("mill", { exits: [{ name: "west", to: "road" }] }),
  ],
  entities: [
    label("keeper", { pursuitMs: 3000 }),
    label("crate", { cover: "in" }),
    label("screen", { cover: "behind" }),
    label("lamp", { light: { flame: true, heat: true } }),
    label("fish", { smell: true }),
  ],
};
const spaceDefinitions = ROOMS.map((id) => ({
  id,
  version: 1,
  parent: null,
  frame: { frameId: `${id}-floor` },
}));
const thing = (objectId: string, spaceId: string, more: object = {}) => ({
  objectId,
  spaceId,
  archetypeId: `${objectId}-kind@1`,
  pose: { frameId: `${spaceId}-floor`, frameVersion: 1, coordinates: [0n, 0n] },
  containment: { kind: "object", capacity: 1 },
  ...more,
});
const someone = { conversationMode: "cognitive" };
const opening = (room: string) =>
  createWorldState({
    schemaVersion: 1,
    tenantId: FIXTURE_SCOPE.tenantId,
    worldId: FIXTURE_SCOPE.worldId,
    timelineId: FIXTURE_SCOPE.timelineId,
    partitionId: FIXTURE_SCOPE.partitionId,
    revision: 7n,
    simulationTime: 0n,
    weather: { rainIntensity: 0 },
    spatialFrames: spaceDefinitions.map(({ frame: { frameId } }) => ({
      frameId,
      version: 1,
      dimensions: 2,
      unit: { name: "millimetre", fractionalDigits: 0 },
      axes: {
        axes: [
          { name: "x", positiveDirection: "east" },
          { name: "y", positiveDirection: "north" },
        ],
      },
      origin: [0n, 0n],
      gravity: { kind: "constant-vector", vector: [0n, -9800n] },
    })),
    entities: [
      thing("crate", "hall"),
      thing("fish", "hall"),
      thing("keeper", room, someone),
      thing("lamp", "hall"),
      thing("screen", "hall"),
    ],
  } as never);
const world = opening("mill");
const RANDOM = serializeNamedRandomState(
  initializeNamedRandomStreams({ version: 1, seed: "hall" }, []),
);
const behavior = {
  schemaVersion: 1,
  version: "1",
  decisionIntervalMs: 1000n,
  hungerPerInterval: 0,
  wetnessPerInterval: 0,
  dryingPerInterval: 0,
  hungerWeight: 0,
  shelterWeight: 0,
};
const pack = {
  schemaVersion: 1,
  packId: "pack",
  packVersion: "1.0.0",
  contentHash: "a".repeat(64),
  archetypes: world.entities.map(({ archetypeId }) => archetypeId),
  policy: behavior,
};

class Play {
  map: object = policy;
  facts: object[] = [];
  state = world;
  seq = 0;
  async command(type: string, payload: object = {}, who = "ada") {
    const { state } = this;
    const visitor = { personaId: who as WorldPersonaId, principalId: `p-${who}` as PrincipalId };
    const request = fixtureRequest(
      { ...FIXTURE_SCOPE, ...visitor, spaceId: "hall" } as never,
      type,
      [],
    );
    const identity = { ...visitor, worldMembershipId: `m-${who}` };
    const caller = { callerKind: "person", authentication: { method: "issuer-token" } };
    const commandId = `command-${String(++this.seq).padStart(3, "0")}`;
    let append!: WorldCommandAppend;
    const { authorization, authorityDecision, command } = request;
    await executeWorldCommand(
      {
        ...request,
        authorization: { ...authorization, ...caller },
        authorityDecision: {
          ...authorityDecision,
          inputs: {
            ...authorityDecision.inputs,
            ...caller,
            ...identity,
            grants: ["runtime:world-command"],
          },
        },
        command: {
          ...command,
          commandId,
          schemaVersion: 1,
          type,
          expected: { partitionRevision: state.revision },
          attribution: { ...command.attribution, ...identity, effectiveActorId: who },
          payload: { schemaVersion: 1, ...payload },
        },
      } as never,
      {
        visitors: {
          policy: this.map as never,
          contentHash: pack.contentHash,
          spaceDefinitions,
          facts: this.facts as never,
        },
        behavior: { behaviorFor: async () => pack as never },
        journal: {
          executeWorldCommand: async (_: unknown, step: (locked: never) => WorldCommandAppend) => {
            const ids = createDeterministicIdSource({
              commandId: "hall" as never,
              eventIndex: 0,
              randomStream: "hall",
            });
            const document = {
              state,
              randomState: RANDOM,
              schedules: createWorldSchedules(state, pack as never, ids),
            };

            const visitors = visitorsOf(state);
            const locked = {
              document,
              schedules: [],
              coveredHeadSequence: 0n,
              revision: state.revision,
              packContentHash: pack.contentHash,
              visitorAnchor: state.visitors?.[0]?.spaceId ?? null,
              visitorSenses: sensesOf(visitors, undefined),
              visitorListeners: state.visitors ?? [],
              holdings: { possessions: visitors.held(), presentPersonas: [] },
            };
            append = step(locked as never);
            const live = new LivePartition(document as never);
            const { state: kept, rowChanges: _rows, ...told } = step({ ...locked, live } as never);
            const { state: decoded, rowChanges: _changes, ...plain } = append;
            expect(live.steps()?.materialized ?? 0).toBe(0);
            expect(told).toEqual(plain);
            expect(kept?.stateHash).toBe(decoded?.stateHash);
            return { value: append.stableResult, events: [], projectionDelta: null };
          },
        },
      } as never,
    );

    const replayed = append.events.reduce((at, event) => {
      if (changesWorld(event.type)) return replayVisitorEvent(at, event);
      const { kernelEvent } = (event.payload ?? {}) as { kernelEvent?: never };
      return kernelEvent
        ? reduceWorldEvent(at, decodeCanonicalNode(kernelEvent) as WorldEvent)
        : at;
    }, state);
    if (append.state) {
      this.state = decodeStoredPartitionDocument(append.state).state;
      expect(this.state).toEqual(replayed);
    }
    return append;
  }
  advance(targetTime: bigint) {
    return this.command("world.advance", { targetTime, maxInputs: 64, maxEvents: 1024 });
  }
  sense(kind: string, target: string) {
    return this.command("visitor.sense", { action: { kind, target } });
  }
  get keeper() {
    return this.state.entities.find((t) => t.objectId === "keeper")!.spaceId;
  }
  get trail() {
    return this.state.pursuits?.[0];
  }
}

it("searches the last heard room at the pack pace and loses a hidden visitor", async () => {
  const play = new Play();
  await play.command("visitor.join");
  expect(play.trail).toBeUndefined();
  const call = await play.command("visitor.sound", { action: { kind: "call" } });
  expect(play.trail).toMatchObject({
    spaceId: "hall",
    sense: "sound",
    status: "searching",
    nextAt: 3000n,
    cause: call.events[0]?.eventId,
  });
  expect((await play.sense("hide", "lamp")).outcome).toBe("rejected");
  await play.sense("hide", "crate");
  expect(play.state.visitors?.[0]?.coverId).toBe("crate");
  await play.advance(2999n);
  expect(play.keeper).toBe("mill");
  const step = await play.advance(3000n);
  expect(step.events.map((e) => e.type)).toContain("character.arrived");
  expect(play.keeper).toBe("road");
  const lost = await play.advance(6000n);
  expect(play.keeper).toBe("hall");
  expect(play.trail).toMatchObject({
    status: "lost",
    nextAt: null,
    spaceId: "hall",
    sense: "sound",
  });
  expect(lost.events.find((e) => e.type === "pursuit.lost")?.causationId).toBe(
    call.events[0]?.eventId,
  );
  const found = await play.command("visitor.sound", { action: { kind: "hum" } });
  expect(found.events[0]?.payload).toMatchObject({ saw: [], witnesses: ["keeper"] });
  expect(found.events.find((e) => e.type === "pursuit.found")?.causationId).toBe(
    found.events[0]?.eventId,
  );
  expect(play.trail).toMatchObject({ status: "found", sense: "sound" });
  await play.command("visitor.move", { exit: "out" });
  expect(play.state.visitors?.[0]?.coverId).toBeUndefined();
  expect(play.trail?.spaceId).toBe("hall");
  await play.advance(9000n);
  expect(play.trail?.status).toBe("lost");
  expect(play.keeper).toBe("hall");
});

it("follows a carried light through a lit way and finds the visitor behind cover by smell", async () => {
  const play = new Play();
  const nearby = opening("road");
  play.state = createWorldState({
    ...nearby,
    entities: nearby.entities.map((t) => {
      return t.objectId === "lamp" || t.objectId === "fish"
        ? { ...t, heldBy: { kind: "persona", personaId: "ada" as WorldPersonaId } }
        : t;
    }),
  });
  await play.command("visitor.join");
  await play.sense("hide", "screen");
  expect(play.state.visitors?.[0]?.coverId).toBe("screen");
  expect(play.trail).toBeUndefined();
  await play.sense("light", "lamp");
  expect(play.trail).toMatchObject({ sense: "light", sourceId: "lamp", nextAt: 3000n });
  await play.advance(3000n);
  expect(play.keeper).toBe("hall");
  expect(play.trail).toMatchObject({ sense: "light", status: "found" });
  await play.sense("extinguish", "lamp");
  expect(play.trail).toMatchObject({ sense: "smell", sourceId: "fish", status: "found" });
});

it("catches up two strides and sees a visitor still in the open", async () => {
  const play = new Play();
  await play.command("visitor.join");
  await play.command("visitor.sound", { action: { kind: "call" } });
  const result = await play.advance(10000n);
  expect(
    result.events.filter((e) => e.type === "character.arrived").map((e) => e.simulationTime),
  ).toEqual([3000n, 6000n]);
  expect(play.trail).toMatchObject({ status: "found", sense: "sight", nextAt: null });
});

it("respects the body’s senses and a way that a lone character cannot take", async () => {
  const play = new Play();
  play.facts = [{ subject: "keeper-kind", fact: "senses", value: ["sight"] }];
  await play.command("visitor.join");
  await play.command("visitor.sound", { action: { kind: "call" } });
  expect(play.trail).toBeUndefined();
  const blocked = new Play();
  blocked.map = {
    ...policy,
    spaces: [
      ...policy.spaces.slice(0, 2),
      label("mill", { exits: [{ name: "west", to: "road", way: { high: true } }] }),
    ],
  };
  await blocked.command("visitor.join");
  await blocked.command("visitor.sound", { action: { kind: "call" } });
  expect(blocked.trail?.status).toBe("searching");
  await blocked.advance(3000n);
  expect(blocked.keeper).toBe("mill");
  expect(blocked.trail).toMatchObject({ status: "lost", nextAt: null });
});

it("takes a new bearing on a call, keeping the pending stride", async () => {
  const play = new Play();
  play.map = {
    ...policy,
    entities: [label("keeper", { pursuitMs: 4500 }), ...policy.entities.slice(1)],
  };
  await play.command("visitor.join");
  await play.command("visitor.sound", { action: { kind: "call" } });
  await play.advance(2000n);
  await play.command("visitor.move", { exit: "out" });
  expect(play.trail?.spaceId).toBe("hall");
  await play.command("visitor.sound", { action: { kind: "call" } });
  expect(play.trail).toMatchObject({ spaceId: "road", nextAt: 4500n });
  await play.advance(4500n);
  expect(play.trail).toMatchObject({ spaceId: "road", status: "found" });
});

it("shared light stops at a covered hatch before reaching a pursuer", () => {
  const map = {
    ...policy,
    spaces: [
      label("hall", {
        lights: ["road"],
        exits: [{ name: "out", to: "road", way: { covers: ["crate"] } }],
      }),
      ...policy.spaces.slice(1),
    ],
  };
  const nearby = opening("road");
  const signal = { cause: "act", visitorKey: "ada", spaceId: "hall", personaId: "ada" };
  const track = (covered: boolean) => {
    const state = createWorldState({
      ...nearby,
      entities: nearby.entities.map((item) =>
        item.objectId === "lamp"
          ? { ...item, burning: true, heldBy: { kind: "persona", personaId: "ada" } }
          : item,
      ),
      fastenings: {
        latches: {},
        braces: covered ? [{ objectId: "crate", spaceId: "hall", exit: "out" }] : [],
      },
    } as never);
    return pursuitSignals(state, map as never, signal as never);
  };
  expect(track(false)).toMatchObject([
    { type: "pursuit.tracked", payload: { sense: "light", sourceId: "lamp" } },
  ]);
  expect(track(true)).toEqual([]);
});

it("shows a carried light to whoever the perception policy lets see, lamp or element fire", () => {
  const nearby = opening("road");
  const lit = (burning: boolean, more: object = {}) =>
    createWorldState({
      ...nearby,
      ...more,
      entities: nearby.entities.map((t) =>
        t.objectId === "lamp"
          ? {
              ...t,
              ...(burning && { burning: true }),
              heldBy: { kind: "persona", personaId: "ada" as WorldPersonaId },
            }
          : t,
      ),
    } as never);
  const sees = (state: ReturnType<typeof lit>, denied: object = {}) => {
    const kept = { viewers: [], subscribers: [], attention: [], occlusions: [], access: [] };
    const perception = {
      ...{ policyVersion: "1", actors: ["keeper"], modality: "sight", modalities: {} },
      policy: {
        ...{ version: 3, modalities: [{ modality: "sight", range: 0 }] },
        ...{ ...kept, ...denied },
      },
    };
    const signal = {
      ...{ cause: "act", visitorKey: "ada", spaceId: "hall" },
      personaId: "ada" as WorldPersonaId,
    };
    return pursuitSignals(state, policy as never, signal as never, perception).length > 0;
  };
  const lamp = lit(true);
  const observerId = "keeper";
  expect(sees(lamp)).toBe(true);
  expect(sees(lamp, { occlusions: [{ observerId, modality: "sight" }] })).toBe(false);
  expect(sees(lamp, { attention: [{ observerId, modality: "sight" }] })).toBe(false);
  expect(sees(lamp, { access: [{ observerId, effect: "deny" }] })).toBe(false);
  expect(sees(lit(false))).toBe(false);
  const elements = { things: { lamp: { heat: "burning", since: 0n } } };
  expect(sees({ ...lit(false), elements } as never)).toBe(true);
});

it("records who went after the visitor before what other visitors privately heard", async () => {
  const play = new Play();
  const hum = { id: "hum", spaceId: "hall", radius: 1, silentWhenBurningIn: ["hall"] };
  play.map = {
    ...policy,
    mobility: {
      ...{ acceptsGifts: [], archetypes: [{ id: "lamp-kind", mobility: "world" }] },
      bindings: [
        {
          ...{ policyId: "carry", policyVersion: "1", scopeId: "world", scopeType: "world" },
          rules: { crossSpace: "allow", moveWithinSpace: "allow" },
        },
      ],
    },
    standingSounds: [{ ...hum, description: "Hums.", stopped: "Hush.", returned: "Hums again." }],
  };
  const nearby = opening("road");
  play.state = createWorldState({
    ...nearby,
    entities: nearby.entities.map((t) =>
      t.objectId === "lamp"
        ? { ...t, burning: true, heldBy: { kind: "persona", personaId: "ada" as WorldPersonaId } }
        : t,
    ),
  });
  await play.command("visitor.join");
  await play.command("visitor.join", {}, "bo");
  const left = await play.command("visitor.move", { exit: "out" });
  expect(left.events.map(({ type }) => type)).toEqual([
    "VisitorTransition",
    "visitor.mobility",
    "pursuit.found",
    "visitor.hearing",
  ]);
  expect(left.stableResult).toMatchObject({ eventCount: 2 });
});
