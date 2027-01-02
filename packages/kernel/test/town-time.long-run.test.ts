// test-tier: 2
// test-seconds: 35
// test-claim: A quiet hour visits no resident. Daily and single-step months preserve exact results
//   through 12,800 lives with at most half the needs integrations at town scale.
// test-reason: The month at town scale belongs with the nightly long horizons.

import { createHash } from "node:crypto";
import type { SimTimeMs } from "@clockgrove/contracts";
import { createWorldState } from "@clockgrove/domain";
import { expect, it, vi } from "vitest";
import { canonicalSerialize } from "../src/canonical.js";
import { LiveWorld } from "../src/live-world/world-rows.js";
import { createScheduleQueue } from "../src/scheduler.js";
import { decisionSchedule } from "../src/world/schedules.js";
import { executeWorldKernel, type WorldSemanticEvent } from "../src/world.js";
import { type LifeWorld, lifeInput } from "./lifecycle.scenario.js";
import { town } from "./town.scenario.js";

// Count without retaining millions of call arguments. Always run the real arithmetic.
const calls = vi.hoisted(() => ({ count: 0 }));
vi.mock(import("../src/world/needs-integration.js"), async (original) => {
  const { integrateNeedsWith } = await original();
  return {
    integrateNeedsWith(...args: Parameters<typeof integrateNeedsWith>) {
      calls.count++;
      return integrateNeedsWith(...args);
    },
  };
});

function digest(...values: unknown[]) {
  const hash = createHash("sha256");
  for (const value of values) hash.update(canonicalSerialize(value));
  return hash.digest("hex");
}

const hour = 3_600_000n;
const day = 24n * hour;
function advance(world: LifeWorld, live: LiveWorld, target: bigint) {
  const input = lifeInput(
    { ...world, state: live.current },
    "settle-" + target,
    target,
    1024,
    409600,
  );
  if (input.input.kind !== "command") throw new Error("command required");
  const command = input.input.command;
  const outcome = executeWorldKernel(
    {
      ...input,
      input: {
        kind: "command",
        command: { ...command, payload: { ...command.payload, lazy: true } },
      },
    },
    { mode: "production", live },
  );
  if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
  expect(outcome.result.complete).toBe(true);
  return outcome.result;
}

// f6fbb3c5, before integration reuse. Command identities differ across the two paths,
// so compare each complete, ordered event stream and its outcome to its own baseline.
it.each([
  [
    128,
    "d2dcebe29066f591d7b82d1e490f5305579831956f4a5e276d946332f9aef2ab",
    "351aee76ac4a66581620e6378c948777457e0746f9c41f6f6ceb0f47ed6d58a4",
  ],
  [
    1280,
    "82a5673e17aa70fff6c624907c4b28ffecd8a70074ccce5a18e8e19aeaf946d4",
    "fca2174ee5f929f4a49f453a2b4858a8568eff764c43bbef6e87feffb075eb87",
  ],
  [
    12800,
    "642211c004c0ffc1c67d1a4b5106f60685093a8c7022145f457477b7f75a8ca9",
    "9b3fc1e2221770d371c673d19f6c8cfe0733b5d7d07d10661421086f019092b6",
  ],
] as const)("settles a quiet month for %i residents", async (size, dailyDigest, singleDigest) => {
  const initial = await town(size, "market");
  // Sample between rounds of decisions. One earlier wake interrupts the dry spell.
  const schedules = createScheduleQueue(
    initial.schedules.map((item, index) =>
      decisionSchedule(
        initial.state,
        item.payload.objectId,
        item.id,
        ((index === 0 ? 30n : 31n) * day) as SimTimeMs,
      ),
    ),
  );
  const start = { ...initial, schedules };
  const live = LiveWorld.from(start.state);
  let world: LifeWorld = start;
  const events: WorldSemanticEvent[] = [];
  calls.count = 0;
  for (let d = 1n; d <= 30n; d++) {
    const step = advance(world, live, d * day);
    events.push(...step.events);
    world = { ...world, schedules: step.schedules, random: step.updatedRandomState };
  }
  const daily = calls.count;
  // Take the look on the same owner, then undo it before comparing the two versions.
  const trial = live.hold();
  void live.fingerprint;
  const before = live.steps();
  const quiet = advance(world, live, 30n * day + hour);
  void live.fingerprint;
  const after = live.steps();
  expect(quiet.events.map((event) => event.type)).toEqual(["time.advanced"]);
  expect(quiet.schedules === world.schedules).toBe(true);
  expect(quiet.access).toEqual({ reads: [["world", "header"]], writes: [["world", "header"]] });
  expect([
    after.reads - before.reads,
    after.writes - before.writes,
    after.hashed - before.hashed,
    after.materialized - before.materialized,
    after.sorted - before.sorted,
  ]).toEqual([1, 1, 1, 0, 0]);
  trial.undo();
  const asleep = LiveWorld.from(start.state);
  calls.count = 0;
  const once = advance(start, asleep, 30n * day);
  const single = calls.count;
  expect(digest(events, live.state, live.fingerprint, world.random, world.schedules)).toBe(
    dailyDigest,
  );
  expect(
    digest(once.events, asleep.state, asleep.fingerprint, once.updatedRandomState, once.schedules),
  ).toBe(singleDigest);
  if (size === 12800) {
    // Calls to integrateNeedsWith on f6fbb3c5, excluding setup and the undone hour.
    const baseline = { daily: 3_648_006, single: 3_929_606 };
    console.log("Needs integrations", { baseline, actual: { daily, single } });
    expect(daily).toBeGreaterThan(0);
    expect(single).toBeGreaterThan(0);
    expect(daily).toBeLessThanOrEqual(baseline.daily / 2);
    expect(single).toBeLessThanOrEqual(baseline.single / 2);
  }
  expect(live.current.simulationTime).toBe(30n * day);
  expect(live.current.revision).toBe(start.state.revision + BigInt(events.length));
  expect(events.map((e) => [e.type, e.simulationTime])).toEqual(
    once.events.map((e) => [e.type, e.simulationTime]),
  );
  expect(live.fingerprint).toBe(asleep.fingerprint);
  expect(live.state).toEqual(asleep.state);
  expect(world.random).toEqual(once.updatedRandomState);
  expect(world.schedules).toEqual(once.schedules);
  expect(world.schedules.every((item) => item.dueAt === 31n * day)).toBe(true);
  expect(events.filter((e) => e.type === "weather.transitioned")).toHaveLength(30);
  expect(events.filter((e) => e.type === "routine.selected")).toHaveLength(1);
  expect(events.filter((e) => e.type === "needs.changed")).toHaveLength(1);
  expect(events.filter((e) => e.type === "wellbeing.integrated")).toHaveLength(1);
  expect(live.state.entities.map((e) => e.objectId)).toEqual(
    start.state.entities.map((e) => e.objectId),
  );
  expect(world.template.learnedCognition?.entries.map((e) => e.actorId)).toEqual(
    start.state.entities.map((e) => e.objectId),
  );
  const stages = start.state.lifecycle!.entries.filter(({ bornAt }) => {
    const adulthood = bornAt + 18n * 365n * day;
    return adulthood > 0n && adulthood <= 30n * day;
  });
  expect(events.filter((e) => e.type === "lifecycle.stage-changed")).toHaveLength(stages.length);
  // One phase and weather boundary each day, one integrated decision, plus actual birthdays.
  expect(events.length).toBe(2 * 30 + 3 + stages.length);
  const rate = events.length / (size * 30);
  expect(rate).toBeLessThanOrEqual(1);
  console.log(
    `${size} residents, 30 days, ${events.length} kernel events, ${rate} per resident-day`,
  );
});

it("wakes a hungry resident at the exact threshold before the next queued decision", async () => {
  const sample = await town(128, "lunch");
  const resident = sample.state.entities[0]!;
  const state = createWorldState({
    ...sample.state,
    entities: [
      {
        ...resident,
        actor: {
          ...resident.actor!,
          meters: resident.actor!.meters.map((m) =>
            m.name === "hunger" ? { ...m, value: 9999 } : m,
          ),
        },
      },
      ...sample.state.entities.slice(1),
    ],
  });
  const schedules = createScheduleQueue(
    sample.schedules.map((item) =>
      decisionSchedule(state, item.payload.objectId, item.id, day as SimTimeMs),
    ),
  );
  const start = { ...sample, state, schedules };
  const live = LiveWorld.from(state);
  // Five hunger points per day. The resident is one point below urgent.
  const crossing = day / 5n;
  const first = advance(start, live, hour);
  const until = advance({ ...start, schedules: first.schedules }, live, crossing - 1n);
  expect(until.schedules === first.schedules).toBe(true);
  const due = advance({ ...start, schedules: until.schedules }, live, crossing);
  expect(
    due.events
      .filter((e) => e.type === "needs.threshold-crossed")
      .map((e) => [e.simulationTime, e.payload]),
  ).toEqual([[crossing, { objectId: resident.objectId, need: "hunger", value: 10000 }]]);
  expect(due.schedules.at(-1)?.dueAt).toBe(crossing + day);
  expect(due.schedules.at(-1)?.payload.objectId).toBe(resident.objectId);
});
