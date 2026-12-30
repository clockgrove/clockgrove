// test-tier: 0
// test-seconds: 6
// test-claim: A quiet hour reads only the clock in a mixed town through 12,800 residents and wakes at the next round.
import type {
  EventId,
  ObjectId,
  PrincipalId,
  SimTimeMs,
  WorldMembershipId,
  WorldPersonaId,
} from "@clockgrove/contracts";
import { createWorldState, type WorldBehaviorPolicy } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { LiveWorld } from "../src/live-world/world-rows.js";
import { createScheduleQueue } from "../src/scheduler.js";
import { decisionSchedule } from "../src/world/schedules.js";
import { executeWorldKernel, type WorldKernelInput } from "../src/world.js";
import { DEFAULT_UTILITY } from "./decisions.scenario.js";
import { lifeInput } from "./lifecycle.scenario.js";
import { town } from "./town.scenario.js";

const hour = 3_600_000n;
it.each([
  { size: 128, step: "drop" },
  { size: 12_800, step: "drop" },
  { size: 128, step: "blocked go" },
])(
  "reads only the clock before a guard's $step round among $size residents",
  async ({ size, step }) => {
    const start = await town(size, "market");
    const [player, guard] = start.state.entities;
    const playerId = player!.objectId;
    const residentId = guard!.objectId;
    const { spaceId, pose } = guard!;
    const gate = "gate" as ObjectId;
    const state = createWorldState({
      ...start.state,
      // A place accepts returning travellers even at the resident limit.
      place: { placeId: spaceId, first: true },
      entities: [
        { objectId: gate, archetypeId: "reference.shelter@1", spaceId, pose },
        ...start.state.entities,
        {
          objectId: "sheep" as ObjectId,
          archetypeId: "fixture.sheep@1",
          spaceId,
          pose,
          conversationMode: "cognitive",
        },
      ],
      visitors: [
        {
          personaId: "ada" as WorldPersonaId,
          principalId: "ada" as PrincipalId,
          worldMembershipId: "ada" as WorldMembershipId,
          spaceId,
          placedBy: "joined" as EventId,
          turn: 1,
          discoveries: [],
          crossings: [],
        },
      ],
      confrontations: [{ id: "gate", playerId, residentId, phase: "ready" }],
      confrontationMemories: [],
    });
    const outcome = { playerTo: gate, residentTo: gate, memory: "The gate was held." };
    const pack = start.template.pack.pack;
    const policy: WorldBehaviorPolicy = {
      ...pack.policy,
      utility: {
        schemaVersion: 1,
        scorer: "clockgrove.routine-utility",
        scorerVersion: 1,
        travelWeight: DEFAULT_UTILITY.travelWeight,
        expectationWeight: DEFAULT_UTILITY.expectationWeight,
        unitsPerSecond: DEFAULT_UTILITY.unitsPerSecond,
        perceptionRange: DEFAULT_UTILITY.perceptionRange,
        biteQuantity: DEFAULT_UTILITY.biteQuantity,
      },
      confrontations: [
        {
          id: "gate",
          kind: "standoff",
          playerId,
          residentId,
          at: gate,
          tell: "A pause.",
          outcomes: { win: outcome, lose: outcome },
        },
      ],
    };
    const template: WorldKernelInput = {
      ...start.template,
      policies: { ...start.template.policies, policy },
      pack: {
        ...start.template.pack,
        pack: { ...pack, archetypes: [...pack.archetypes, "fixture.sheep@1"], policy },
      },
      search: {
        map: {
          entrySpaceId: spaceId,
          spaces: [{ id: spaceId, name: "Gate", description: "The gate.", exits: [] }],
          spaceDefinitions: [
            { id: spaceId, version: 1, parent: null, frame: { frameId: pose.frameId } },
          ],
          entities: state.entities.map(({ objectId: id }) => ({ id, name: id, description: id })),
          facts: [{ subject: "fixture.sheep", fact: "led", value: "comes" }],
          residentRounds: [
            {
              actorId: "sheep",
              startSpaceId: spaceId,
              intervalMs: Number(5n * hour),
              steps: [{ kind: "drop", objectId: gate }],
            },
            {
              actorId: residentId,
              startSpaceId: spaceId,
              intervalMs: Number(2n * hour),
              repeat: true,
              steps:
                step === "blocked go"
                  ? [{ kind: "go", exit: "closed" }]
                  : [{ kind: "drop", objectId: gate }],
            },
          ],
        },
      },
    };
    const live = LiveWorld.from(state);
    let schedules = createScheduleQueue(
      start.schedules.map((item) =>
        decisionSchedule(state, item.payload.objectId, item.id, (8n * hour) as SimTimeMs),
      ),
    );
    let random = start.random;
    function advance(target: bigint) {
      const input = lifeInput(
        { template, state: live.current, schedules, random },
        "step-" + target,
        target,
        1024,
        409600,
      );
      if (input.input.kind !== "command") throw new Error("command required");
      const { command } = input.input;
      const result = executeWorldKernel(
        {
          ...input,
          input: {
            kind: "command",
            command: { ...command, payload: { ...command.payload, lazy: true } },
          },
        },
        { mode: "production", live },
      );
      if (!result.ok) throw new Error(JSON.stringify(result.error));
      expect(result.result.complete).toBe(true);
      schedules = result.result.schedules;
      random = result.result.updatedRandomState;
      return result.result;
    }
    function quietUntil(target: bigint) {
      const before = live.steps();
      const result = advance(target);
      expect(live.steps().reads - before.reads).toBe(1);
      expect(live.steps().materialized).toBe(before.materialized);
      expect(result.access?.reads).toEqual([["world", "header"]]);
      expect(result.events.map((event) => event.type)).toEqual(["time.advanced"]);
    }
    const trial = live.hold();
    quietUntil(hour);
    trial.undo();
    quietUntil(1n);
    schedules = createScheduleQueue([...schedules]);
    const replacement = live.hold();
    quietUntil(hour + 1n);
    replacement.undo();
    // Commit a visitor turn through the live place, invalidating the state identity.
    const place = live.place({ personas: ["ada"] })!;
    const visitors = state.visitors!.map((body) => ({ ...body, turn: body.turn + 1 }));
    place.stage(createWorldState({ ...place.state, visitors })).commit();
    quietUntil(hour + 1n);
    const beforeWake = live.steps();
    const wake = advance(2n * hour);
    if (step === "blocked go") {
      const blocked = { actorId: residentId, index: 0, nextAt: null, retryAt: 4n * hour };
      expect(wake.events.find((event) => event.type === "resident.stepped")?.payload).toMatchObject(
        blocked,
      );
      quietUntil(3n * hour);
      const retry = advance(4n * hour);
      expect(retry.access?.reads).toContainEqual(["thing", residentId]);
      expect(retry.events.filter((event) => event.type === "resident.stepped")).toEqual([]);
      const other = advance(5n * hour);
      expect(
        other.events
          .filter((event) => event.type === "resident.stepped")
          .map((event) => event.payload.actorId),
      ).toEqual(["sheep"]);
      expect(live.state.residentRounds).toContainEqual(blocked);
      return;
    }
    expect(live.steps().reads - beforeWake.reads).toBe(7);
    expect(live.steps().materialized).toBe(beforeWake.materialized);
    expect(
      wake
        .access!.reads.filter(([, id]) => id.startsWith("resident-"))
        .map(([table, id]) => [table, id])
        .sort(),
    ).toEqual([
      ["lifecycle", residentId],
      ["thing", residentId],
      ["wellbeing", residentId],
    ]);
    expect(wake.events.find((event) => event.type === "resident.stepped")?.payload).toMatchObject({
      actorId: residentId,
      nextAt: 4n * hour,
    });
    // The next wake now follows the stored cursor.
    quietUntil(3n * hour);
    if (size === 128) {
      expect(
        advance(4n * hour).events.find((event) => event.type === "resident.stepped")?.payload,
      ).toMatchObject({
        actorId: residentId,
        nextAt: 6n * hour,
      });
      expect(
        advance(5n * hour).events.find((event) => event.type === "resident.stepped")?.payload,
      ).toMatchObject({
        actorId: "sheep",
        nextAt: null,
      });
    }
    expect(live.state.visitors).toEqual(visitors);
  },
);
