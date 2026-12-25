// test-tier: 0
// test-seconds: 3
// test-claim: the recorded inputs of a lift playtest and of a know-how playtest, sent as visitors' own
//   acts to a living world, give what the private game gave: two lift, carry and set down a chest as one
//   act, and what is read or worked out is taught on by one act to visitors and characters; work tires a
//   visitor until world time rests them; each act's journal replays to the same state; and residents
//   perceive a lift once, by all who did it
import { decodeCanonicalNode, decodeOpaqueId } from "@clockgrove/contracts";
import {
  createWorldState,
  reduceWorldEvent,
  type WorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import {
  createDeterministicIdSource,
  createWorldSchedules,
  emptyVisitorSenses,
  initializeNamedRandomStreams,
  serializeNamedRandomState,
} from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  behaviorPackOf,
  createSimulatorPackPorts,
  type GameAction,
  seedGenesis,
} from "../../simulator/src/index.js";
import { sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import {
  KNOW_HOW_PLAYTEST,
  LIFT_PLAYTEST,
} from "../../simulator/test/fixtures/people-playtests.js";
import { lighthouseSource } from "../../simulator/test/fixtures/winnability.js";
import {
  buildWorldPack,
  decodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "../../world-pack-sdk/src/index.js";
import {
  changesWorld,
  decodeStoredPartitionDocument,
  executeWorldCommand,
  LivePartition,
  replayVisitorEvent,
  type WorldCommandAppend,
} from "../src/index.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

type Policy = ReturnType<typeof parseVisitorPolicy>;
const PLAYERS = {
  ada: "visitor-person-1",
  ana: "visitor-person-1",
  bo: "visitor-person-2",
} as const;
type Player = keyof typeof PLAYERS;

/** What each act of the private game is, sent to a living world. */
function sent(action: GameAction): readonly [type: string, payload: object] {
  switch (action.kind) {
    case "move":
      return ["visitor.move", { exit: action.exit }];
    case "pickup":
      return ["visitor.mobility", { action }];
    case "use": {
      const { kind: _use, ...use } = action;
      return ["visitor.use", use];
    }
    // Learning from a character is asking it to teach: one act of teaching, by whoever knows.
    case "learn": {
      const taught = { kind: "teach", knowHow: action.knowHow };
      return ["visitor.ask", { characterId: action.from, action: taught }];
    }
    default:
      return ["visitor.commons", { action }];
  }
}

const PERCEPTION = {
  policyVersion: "people-1",
  actors: ["beacon.lamp", "beacon.master", "beacon.pilot"],
  modality: "sight",
  modalities: {},
  policy: {
    version: 3,
    modalities: [
      { modality: "sight", range: 20_000 },
      { modality: "sound", range: 20_000 },
    ],
    viewers: [],
    subscribers: [],
    attention: [],
    occlusions: [],
    access: [],
  },
};

/** The lighthouse as a living world, which `edit` changes; a player joins with their first act. */
async function living(edit: (policy: Policy) => object, facts: object[] = []) {
  const ports = { sha256: sha256Hex };
  const packPorts = createSimulatorPackPorts(ports);
  const source = await lighthouseSource(edit);
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  const { spaces } = validated.value;
  const pack = behaviorPackOf(validated.value, seeded.value.bundle.artifact)!;
  const path = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  const random = initializeNamedRandomStreams({ version: 1, seed: "hall" }, []);
  // What a character was born knowing is stored apart, so it is no part of what an act leaves.
  const { scriptedCognition: _private, ...born } = seeded.value.bundle.state;
  let state: WorldState = born;
  let acts = 0;

  async function act(who: Player | "beacon.pilot", type: string, payload: object) {
    const byCharacter = who === "beacon.pilot";
    const persona = byCharacter ? "nobody" : PLAYERS[who];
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
            ...(byCharacter
              ? { effectiveActorId: who }
              : { ...identity, effectiveActorId: persona }),
          },
          payload: { schemaVersion: 1, ...payload },
        },
        ...(byCharacter && { ruleFiringId: "firing", perceivedEventId: "seen" }),
      } as never,
      {
        visitors: {
          policy,
          contentHash: pack.contentHash,
          spaceDefinitions: spaces,
          facts,
        },
        perception: { policyFor: async () => PERCEPTION },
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
            append = step({
              document,
              live,
              schedules: document.schedules,
              coveredHeadSequence: 0n,
              revision: state.revision,
              packContentHash: pack.contentHash,
              visitorAnchor: bodies.find(({ personaId }) => personaId === persona)?.spaceId ?? null,
              visitorSenses: emptyVisitorSenses,
              visitorListeners: bodies,
              holdings: {
                possessions: state.entities.flatMap(({ objectId, heldBy }) =>
                  heldBy ? [{ objectId, holder: heldBy }] : [],
                ),
                presentPersonas: [],
              },
            } as never);
            expect(live.steps()?.materialized ?? 0).toBe(0);
            return { value: append.stableResult, events: [], projectionDelta: null };
          },
        },
      } as never,
    );
    // The journal alone gives the state the act left.
    const told: WorldEvent[] = [];
    const replayed = append.events.reduce((at, event) => {
      if (changesWorld(event.type)) return replayVisitorEvent(at, event);
      const { kernelEvent } = (event.payload ?? {}) as { kernelEvent?: never };
      if (!kernelEvent) return at;
      told.push(decodeCanonicalNode(kernelEvent) as WorldEvent);
      return reduceWorldEvent(at, told.at(-1)!);
    }, state);
    if (append.state) {
      state = decodeStoredPartitionDocument(append.state).state;
      expect(replayed).toEqual(state);
    }
    const result = append.stableResult as { refusal?: { code: string; reason: string } };
    return {
      ...result,
      code: result.refusal?.code,
      told,
      types: append.events.map((event) => event.type),
      /** What residents perceived of it: who, which event, and who they saw do it. */
      perceived: (append.perceptions?.perceptions ?? []).flatMap(({ draft }) => {
        const { sourceEventType, perceived } = draft.payload as {
          sourceEventType: string;
          perceived?: { actorIds?: readonly string[] };
        };
        return draft.type === "PerceptionRecorded"
          ? [[draft.actorId, sourceEventType, perceived?.actorIds]]
          : [];
      }),
    };
  }
  return {
    act,
    join: (who: Player) => act(who, "visitor.join", {}),
    /** The recorded input as it stands, sent by the player who made it. */
    play: ([who, action]: readonly [Player, GameAction]) => act(who, ...sent(action)),
    body: (who: Player) => state.visitors?.find(({ personaId }) => personaId === PLAYERS[who]),
    thing: (id: string) => state.entities.find(({ objectId }) => objectId === id),
    lifts: () => state.lifts,
    /** World time goes by, and nothing else. */
    later(ms: bigint) {
      state = createWorldState({ ...state, simulationTime: state.simulationTime + ms } as never);
    },
  };
}

const CARRIED = [
  ["beacon.chest", "mass", 20_000],
  ["beacon.chest", "size", "two-person"],
  ["beacon.hammer", "mass", 1000],
  ["beacon.hammer", "size", "hand"],
].map(([subject, fact, value]) => ({ subject, fact, status: "confirmed", value }));

/** The rules of the lift playtest: a chest that may leave its room, and a stair to climb. */
const lifting = (policy: Policy) => ({
  ...policy,
  carrying: true,
  spaces: policy.spaces.map(({ denyEntry: _closed, ...space }) => ({
    ...space,
    exits: space.exits.map((exit) =>
      space.id === "beacon.gallery" && exit.name === "up"
        ? { ...exit, way: { climb: true } }
        : exit,
    ),
  })),
  mobility: {
    ...policy.mobility!,
    archetypes: policy.mobility!.archetypes.map((kind) =>
      kind.id === "beacon.chest-kind" ? { ...kind, mobility: "world" as const } : kind,
    ),
  },
  entities: policy.entities.map((entity) =>
    entity.id === "beacon.pilot" ? { ...entity, manner: { heeds: ["lift", "teach"] } } : entity,
  ),
});

it("plays the recorded lift on the living path: two carry a chest as one until either lets go", async () => {
  const play = LIFT_PLAYTEST;
  const world = await living(lifting, CARRIED);
  await world.join("ada");
  await world.join("bo");
  expect((await world.play(play.alone)).refusal).toEqual({
    code: "too-much",
    path: "payload",
    reason: expect.stringContaining("it needs more hands than you have"),
  });
  expect((await world.play(play.ask)).types).toEqual(["lift.asked"]);
  expect(world.lifts()).toMatchObject([{ people: 2, up: false }]);
  const raised = await world.play(play.accept);
  expect(raised.types).toEqual(["lift.answered", "lift.raised"]);
  // Residents perceive one act, by both.
  const both = [PLAYERS.ada, PLAYERS.bo];
  expect(raised.perceived).toEqual([["beacon.master", "lift.raised", both]]);

  const north = await world.play(play.north);
  expect(north.types).toEqual(["lift.carried"]);
  expect([world.body("ada"), world.body("bo"), world.thing("beacon.chest")]).toMatchObject(
    Array(3).fill({ spaceId: "beacon.gallery" }),
  );
  // It is seen from the room they left and from the one they came to, once by each who is there.
  expect(north.perceived).toEqual([
    ["beacon.pilot", "lift.carried", both],
    ["beacon.master", "lift.carried", both],
  ]);
  expect((await world.play(play.up)).refusal).toBeUndefined();
  expect(world.body("ada")).toMatchObject({ spaceId: "beacon.tower" });

  expect((await world.play(play.letGo)).types).toEqual(["lift.set-down"]);
  expect(world.lifts()).toBeUndefined();
  expect((await world.play(play.down)).refusal).toBeUndefined();
  expect([world.body("ada"), world.body("bo"), world.thing("beacon.chest")]).toMatchObject([
    { spaceId: "beacon.gallery" },
    { spaceId: "beacon.tower" },
    { spaceId: "beacon.tower" },
  ]);
  expect((await world.play(play.letGoAgain)).code).toBe("not-together");
});

const LOCKS = {
  id: "simple-locks",
  name: "picking a simple lock",
  opens: [{ use: "open", targetId: "beacon.desk" }],
  readIn: ["beacon.chest"],
};
const GLASS = {
  id: "glass-cutting",
  name: "breaking glass cleanly",
  opens: [{ use: "strike", targetId: "beacon.glass" }],
  workedOutBy: { kind: "use", use: "strike", targetId: "beacon.desk" },
};
const USES: Record<string, object> = {
  "beacon.hammer": { toolUses: ["strike", "open"] },
  "beacon.desk": { targetUses: ["strike", "open"], visitorUses: ["strike", "open"] },
};
const knowing = (more: object) => (policy: Policy) => ({
  ...lifting(policy),
  ...more,
  entities: lifting(policy).entities.map((entity) => ({ ...entity, ...USES[entity.id] })),
});

it("plays the recorded teaching on the living path: one act teaches a visitor and a character", async () => {
  const play = KNOW_HOW_PLAYTEST;
  const world = await living(knowing({ knowHow: [LOCKS, GLASS] }));
  await world.join("ana");
  const pick = { toolId: "beacon.hammer", targetId: "beacon.desk", use: "open" };
  expect(await world.act("ana", "visitor.use", pick)).toMatchObject({ code: "know-how" });
  expect(await world.play(play.read)).toMatchObject({ learned: ["simple-locks"] });
  await world.play(play.hammer);
  expect(await world.play(play.strike)).toMatchObject({ learned: ["glass-cutting"] });
  expect(world.body("ana")?.knowHow).toEqual(["glass-cutting", "simple-locks"]);
  await world.join("bo");
  expect((await world.play(play.untaught)).code).toBe("not-known");
  expect((await world.play(play.toBo)).types).toEqual(["person.learned"]);
  expect(world.body("bo")?.knowHow).toEqual(["simple-locks"]);
  expect((await world.play(play.toBoAgain)).refusal).toMatchObject({
    code: "already-known",
    reason: "They already know that.",
  });
  expect((await world.play(play.toPilotAway)).refusal).toMatchObject({
    code: "not-present",
    reason: "The pilot is not here.",
  });
  await world.play(play.anaNorth);
  await world.play(play.boNorth);
  expect((await world.play(play.fromPilotEarly)).code).toBe("not-known");
  expect((await world.play(play.toPilot)).types).toEqual(["person.learned"]);
  expect(await world.play(play.fromPilot)).toMatchObject({ learned: ["glass-cutting"] });
  expect(world.body("bo")?.knowHow).toEqual(["glass-cutting", "simple-locks"]);
});

it("tires whoever works, refuses them more, and rests them by world time and not by acts", async () => {
  const world = await living(knowing({ tiredness: { limit: 2, restMs: 60_000 } }), CARRIED);
  await world.join("ada");
  const mobility = (kind: string) =>
    world.act("ada", "visitor.mobility", { action: { kind, objectId: "beacon.hammer" } });
  await mobility("pickup");
  await mobility("drop");
  await mobility("pickup");
  await mobility("drop");
  expect((await mobility("pickup")).code).toBe("tired");
  // Doing other things is no rest.
  for (const exit of ["north", "south"])
    expect((await world.act("ada", "visitor.move", { exit })).refusal).toBeUndefined();
  expect((await mobility("pickup")).code).toBe("tired");
  world.later(60_000n);
  expect((await mobility("pickup")).refusal).toBeUndefined();
});

it("lets a character lift with a visitor, lead the way and let go by its own rules", async () => {
  const world = await living(lifting, CARRIED);
  await world.join("ada");
  await world.join("bo");
  for (const input of [LIFT_PLAYTEST.ask, LIFT_PLAYTEST.accept, LIFT_PLAYTEST.north])
    await world.play(input);
  await world.play(LIFT_PLAYTEST.letGo);
  const chest = { objectId: "beacon.chest", personId: PLAYERS.ada };
  const asked = await world.act("beacon.pilot", "character.lift", chest);
  expect(asked.types).toEqual(["lift.asked"]);
  const yes = { kind: "accept", personId: "beacon.pilot", help: "lift", objectId: "beacon.chest" };
  await world.act("ada", "visitor.commons", { action: yes });
  const went = await world.act("beacon.pilot", "character.go", {
    toSpaceId: "beacon.hall",
    reason: "The boat is in.",
  });
  expect(went.types).toEqual(["lift.carried"]);
  expect([
    world.body("ada"),
    world.thing("beacon.pilot"),
    world.thing("beacon.chest"),
  ]).toMatchObject(Array(3).fill({ spaceId: "beacon.hall" }));
  expect((await world.act("beacon.pilot", "character.let-go", {})).types).toEqual([
    "lift.set-down",
  ]);
  // Asked by a visitor, it answers at once.
  const again = { action: { kind: "lift", objectId: "beacon.chest", personId: "beacon.pilot" } };
  expect((await world.act("ada", "visitor.commons", again)).types).toEqual([
    "lift.asked",
    "lift.answered",
    "lift.raised",
  ]);
});
