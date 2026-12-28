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
it.each([128, 12_800])(
  "reads only the clock before a guard's round among %i residents",
  async (size) => {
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
        ...DEFAULT_UTILITY,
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
              steps: [{ kind: "drop", objectId: gate }],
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
    advance(1n);
    const before = live.steps();
    const quiet = advance(hour + 1n);
    const after = live.steps();
    expect(after.reads - before.reads).toBe(1);
    expect(after.materialized).toBe(before.materialized);
    expect(quiet.access?.reads).toEqual([["world", "header"]]);
    expect(quiet.events.map((event) => event.type)).toEqual(["time.advanced"]);
    const wake = advance(2n * hour);
    expect(wake.events.find((event) => event.type === "resident.stepped")?.payload).toMatchObject({
      actorId: residentId,
      nextAt: 4n * hour,
    });
    // The next wake now follows the stored cursor.
    expect(advance(3n * hour).access?.reads).toEqual([["world", "header"]]);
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
    expect(live.state.visitors).toEqual(state.visitors);
  },
);
