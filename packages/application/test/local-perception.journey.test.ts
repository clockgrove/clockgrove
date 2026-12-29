// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 6
// test-claim: A pickup and speech read only local witnesses and leave distant household rows untouched.
import { DEFAULT_DEED_POLICY } from "@clockgrove/contracts";
import { createWorldState } from "@clockgrove/domain";
import {
  DEFAULT_BELIEF_POLICY,
  declaredActors,
  perceptionPolicyOf,
  serializeNamedRandomState,
} from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { town } from "../../kernel/test/town.scenario.js";
import {
  consolidationCadenceOf,
  executeWorldCommand,
  LivePartition,
  type WorldCommandAppend,
  type WorldCommandStep,
  type WorldLearningRead,
} from "../src/index.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

it("reads local witnesses for pickup and speech independently of distant households", async () => {
  const counts = [];
  for (const size of [128, 12800]) {
    const start = await town(size, "market");
    const residents = start.state.entities;
    const [owner, blocked, distant] = residents;
    const { spaceId, pose } = owner!;
    const scope = {
      ...FIXTURE_SCOPE,
      tenantId: start.state.tenantId,
      worldId: start.state.worldId,
      timelineId: start.state.timelineId,
      partitionId: start.state.partitionId,
      spaceId,
    };
    const stone = {
      objectId: "stone",
      archetypeId: "reference.shelter@1",
      spaceId,
      pose,
      containment: { kind: "object", capacity: 1 },
      physics: { movable: true, mass: 320, material: "granite", shape: "sphere", breakable: false },
    };
    const state = createWorldState({
      ...start.state,
      place: { placeId: spaceId, first: true },
      entities: [
        ...residents.map((r, i) => ({
          ...r,
          conversationMode: "cognitive",
          spaceId: i < 3 ? spaceId : "far",
          ...(i === 2 && { pose: { ...pose, coordinates: pose.coordinates.map(() => 30000n) } }),
        })),
        stone,
      ],
    } as never);
    const pack = start.template.pack.pack;
    const behavior = {
      ...pack,
      policy: {
        ...pack.policy,
        ownership: {
          schemaVersion: 1,
          belongings: [
            { objectId: "stone", owner: { kind: "character", objectId: owner!.objectId } },
          ],
        },
      },
    } as never;
    const document = {
      state,
      schedules: start.schedules,
      randomState: serializeNamedRandomState(start.random),
    };
    const live = new LivePartition(document);
    const world = live.begin(behavior);
    world.moveClock(state.simulationTime);
    void world.fingerprint;
    live.settle(true);
    expect(world.physicalHeader).not.toHaveProperty("state.lifecycle.households");
    let inspected = 0;
    const actors = new Proxy(Object.freeze(residents.map((r) => r.objectId)), {
      get(target, key) {
        if (typeof key === "string" && /^\d+$/u.test(key)) inspected++;
        return Reflect.get(target, key);
      },
    });
    const installed = perceptionPolicyOf([
      {
        id: "local",
        version: 1,
        value: {
          type: "clockgrove.perception-policy",
          schemaVersion: 1,
          actors,
          modality: "sight",
          modalities: {},
          policy: {
            version: 3,
            modalities: [
              { modality: "sight", range: 20000 },
              { modality: "sound", range: 20000 },
            ],
            // Exercise distant access rules within the resolver list bound.
            access: residents
              .filter((r) => r !== distant)
              .slice(1, 4097)
              .map(({ objectId }) => ({ observerId: objectId, effect: "deny" })),
            attention: [],
            occlusions: [],
            subscribers: [],
            viewers: [],
          },
        },
      },
    ])!;
    const perception = {
      ...installed,
      actors,
      deeds: { ...DEFAULT_DEED_POLICY, encounters: ["guard", "tell"] },
    } as const;
    declaredActors(perception);
    inspected = 0;
    const policy = {
      spaces: [{ id: spaceId, exits: [] }],
      entities: [{ id: "stone", name: "Stone" }],
      mobility: {
        archetypes: [{ id: "reference.shelter", mobility: "world" }],
        acceptsGifts: [],
        bindings: [
          {
            policyId: "carry",
            policyVersion: "1",
            scopeType: "world",
            scopeId: "world",
            rules: { pickup: "allow", moveWithinSpace: "allow" },
          },
        ],
      },
    };
    const visitor = { personaId: "caller", worldMembershipId: "caller-member" };
    const person = { callerKind: "person", authentication: { method: "issuer-token" } };
    const steps = [];
    const asked: string[][] = [];
    for (const [type, payload] of [
      ["visitor.say", { text: "Good morning." }],
      ["visitor.mobility", { action: { kind: "pickup", objectId: "stone" } }],
    ] as const) {
      const request = fixtureRequest(scope, type, []);
      const { revision } = live.head;
      const before = live.steps()!;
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
              grants: ["runtime:world-command"],
            },
          },
          command: {
            ...request.command,
            schemaVersion: 1,
            type,
            payload: { schemaVersion: 1, ...payload },
            expected: { partitionRevision: revision },
            attribution: {
              ...request.command.attribution,
              principalId: scope.principalId,
              effectiveActorId: visitor.personaId,
              ...visitor,
            },
          },
        } as never,
        {
          behavior: { behaviorFor: async () => behavior, visitorPolicyFor: async () => policy },
          perception: {
            policyFor: async () => perception,
            beliefPolicyFor: async () => DEFAULT_BELIEF_POLICY,
          },
          visitors: {
            contentHash: pack.contentHash,
            spaceDefinitions: [
              { id: spaceId, frame: { frameId: pose.frameId, frameVersion: pose.frameVersion } },
            ],
            policy,
          },
          journal: {
            executeWorldCommand: async (
              req: Parameters<typeof consolidationCadenceOf>[0],
              step: WorldCommandStep,
              learning?: WorldLearningRead,
            ) => {
              expect(learning?.actorIds ?? []).toEqual([]);
              const locked = {
                live,
                document: live.document,
                schedules: [],
                coveredHeadSequence: 0n,
                revision,
                packContentHash: pack.contentHash,
                visitorAnchor: spaceId,
                holdings: { possessions: [], presentPersonas: [] },
                guardEvidenceFor(ids) {
                  asked.push(ids.filter((id) => learning?.guardsProperty?.(id)));
                  return [];
                },
              } as Parameters<WorldCommandStep>[0];
              // As in the locked journal, the meeting is selected on the decoded input.
              expect(learning?.meeting?.({ ...locked, document }, [])).toEqual({
                holders: [owner!.objectId],
                actors: [owner!.objectId],
              });
              append = step(locked);
              expect(append.stableResult).toMatchObject({ status: "committed" });
              expect(consolidationCadenceOf(req, append)?.present).toEqual([
                owner!.objectId,
                blocked!.objectId,
                distant!.objectId,
              ]);
              return { value: append.stableResult, events: [], projectionDelta: null };
            },
          },
        } as never,
      );
      live.settle(true);
      expect([
        ...new Set(append.perceptions?.perceptions?.map(({ draft }) => draft.actorId)),
      ]).toEqual([owner!.objectId]);
      const after = live.steps()!;
      expect(after.materialized).toBe(0);
      steps.push([after.reads - before.reads, after.hashed - before.hashed]);
    }
    expect(asked).toEqual([[owner!.objectId]]);
    expect(inspected).toBe(0);
    expect(steps).toEqual([
      [11, 0],
      [19, 2],
    ]);
    expect(live.document.state.lifecycle?.households).toEqual(state.lifecycle?.households);
    counts.push(steps);
  }
  expect(counts[1]).toEqual(counts[0]);
});
