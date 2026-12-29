// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 4
// test-claim: Bringing a photo reads the same live rows at 100 and 50,000 things and checks the id outside the room.
import { createWorldState } from "@clockgrove/domain";
import { broughtObjectId, serializeNamedRandomState } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { scenarioInput, scenarios } from "../../kernel/test/weather-needs.scenario.js";
import {
  executeWorldCommand,
  LivePartition,
  type WorldCommandAppend,
  type WorldCommandStep,
} from "../src/index.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

const base = await scenarioInput(scenarios.weather);
const initial = base.partition.state;
const pack = { ...base.pack.pack, archetypes: [...base.pack.pack.archetypes, "loose.thing@1"] };
const spaceId = "village";
const personaId = "ada";
const item = "12345678-1234-1234-1234-123456789abc";
const other = "12345678-1234-1234-1234-123456789abd";
const policy = {
  entrySpaceId: spaceId,
  spaces: [{ id: spaceId, name: "Village", description: "A village.", exits: [] }],
  entities: [],
  playerNeeds: { harmSteps: { deepWater: 2400 } },
  bringing: {
    level: "words",
    photograph: { becomes: "a print", needsLight: true, perVisitor: 3, worldTotal: 40 },
  },
};

async function bring(item: string, document: LivePartition["document"], live?: LivePartition) {
  const state = live?.head ?? document.state;
  const { revision } = state;
  const scope = {
    ...FIXTURE_SCOPE,
    tenantId: state.tenantId,
    worldId: state.worldId,
    timelineId: state.timelineId,
    partitionId: state.partitionId,
    spaceId,
  };
  const request = fixtureRequest(scope, `picture-${item}`, []);
  const person = { callerKind: "person", authentication: { method: "issuer-token" } };
  const visitor = { personaId, worldMembershipId: `${personaId}-member` };
  let append!: WorldCommandAppend;
  await executeWorldCommand(
    {
      ...request,
      authorization: { ...request.authorization, ...person },
      authorityDecision: {
        ...request.authorityDecision,
        inputs: {
          ...request.authorityDecision.inputs,
          ...person,
          ...visitor,
          roles: ["builder"],
          grants: ["runtime:world-command"],
        },
      },
      command: {
        ...request.command,
        schemaVersion: 1,
        type: "visitor.bring",
        payload: { schemaVersion: 1, item },
        expected: { partitionRevision: revision },
        attribution: {
          ...request.command.attribution,
          principalId: scope.principalId,
          effectiveActorId: personaId,
          ...visitor,
        },
      },
    } as never,
    {
      behavior: { behaviorFor: async () => pack, visitorPolicyFor: async () => policy },
      visitors: {
        contentHash: pack.contentHash,
        spaceDefinitions: [{ id: spaceId, frame: state.spatialFrames[0] }],
        policy,
      },
      journal: {
        executeWorldCommand: async (_: unknown, run: WorldCommandStep) => {
          append = run({
            document,
            bringing: { item, kind: "photo", wordsSha256: "a".repeat(64) },
            ...(live && { live }),
            schedules: [],
            coveredHeadSequence: 0n,
            revision,
            packContentHash: pack.contentHash,
            visitorAnchor: spaceId,
            holdings: {
              possessions: [],
              presentPersonas: [],
            },
          } as never);
          return { value: append.stableResult, events: [], projectionDelta: null };
        },
      },
    } as never,
  );
  return append;
}

it("brings a picture with the same live reads at 100 and 50,000 things", async () => {
  const counts = [];
  for (const size of [100, 50_000]) {
    const extras = Array.from({ length: size - initial.entities.length }, (_, i) => ({
      objectId: i === 0 ? broughtObjectId(other) : `extra-${i}`,
      spaceId: "away",
      archetypeId: "loose.thing@1",
      pose: initial.entities[0]!.pose,
    }));
    const document = {
      state: createWorldState({
        ...initial,
        place: { placeId: spaceId, first: true },
        visitors: [
          {
            principalId: FIXTURE_SCOPE.principalId,
            worldMembershipId: "ada-member",
            personaId,
            spaceId,
            placedBy: "joined",
            turn: 1,
            discoveries: [],
            crossings: [],
          },
        ],
        entities: [...initial.entities, ...extras],
      } as never),
      schedules: base.schedules,
      randomState: serializeNamedRandomState(base.randomState),
    };
    expect(document.state.entities).toHaveLength(size);
    const live = new LivePartition(document);
    // Finish initial hashing and leave the clock on live rows without a cached snapshot.
    const world = live.begin(pack);
    world.moveClock(initial.simulationTime);
    void world.fingerprint;
    live.settle(true);
    const before = live.steps()!;
    const result = await bring(item, live.document, live);
    expect(result.outcome).toBe("committed");
    live.settle(true);
    const after = live.steps()!;
    expect(after.reads - before.reads).toBe(3);
    expect(after.materialized).toBe(before.materialized);
    counts.push(
      Object.entries(after).map(([key, n]) => [key, n - before[key as keyof typeof before]]),
    );
    expect(live.thing(broughtObjectId(item))).toMatchObject({
      spaceId,
      archetypeId: "clockgrove.brought-photo@1",
    });
    if (size === 100) {
      const plain = await bring(item, document);
      expect(result.events).toEqual(plain.events);
      expect(result.state!.stateHash).toBe(plain.state!.stateHash);
      const collision = await bring(other, live.document, live);
      expect(collision.stableResult).toMatchObject({ refusal: { code: "unavailable" } });
      live.settle(false);
    }
  }
  expect(counts[1]).toEqual(counts[0]);
});
