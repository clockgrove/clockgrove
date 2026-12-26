// test-tier: 0
// test-seconds: 0
// test-claim: The timeline clock installs paused, keeps earned backlog through pauses and clamps
//   backwards server time; where time moves with play only an act or a wait moves it,
//   a wait ends at its first rousing event, and a late choice is kept until a step has recorded it;
//   the world's clock reaches its other places, and no place's own speed does

import { SPATIAL_MAX_TIME } from "@clockgrove/domain";
import { VISITOR_ACT_KINDS, type WorldSemanticEvent } from "@clockgrove/kernel";
import { describe, expect, it } from "vitest";
import {
  CLOCK_POLICY_CHANGED,
  clockEarnedSimulationTime,
  clockRunsOnItsOwn,
  clockTarget,
  createTimelineClockPolicy,
  decodeClockCommand,
  decodeGenesisClockPolicy,
  decodeTimelineClockPolicy,
  forkedClockPolicy,
  type HeldChoice,
  LateChoices,
  placeMessages,
  playedClockPolicy,
  rousedClockPolicy,
  SET_PLACE_SPEED,
  slowedSpells,
  transitionTimelineClockPolicy,
  undoneClockPolicy,
} from "../src/index.js";
import { clockChange, followedClockPolicy } from "../src/timeline-clock.js";
import { visitorFamilies } from "../src/visitor/registered.js";
import { rousedIn, visitorActKind } from "../src/world-command/play-time.js";
import type { UtilityPick } from "../src/world-command/types.js";

const genesis = {
  epoch: 100n,
  wallEpoch: "1970-01-01T00:00:00.000Z",
  simulationMillisecondsPerWallMillisecond: 60,
  decisionIntervalMs: 100n,
};
const initial = createTimelineClockPolicy(genesis, 100n, 1_000_000n);
const resume = decodeClockCommand("ResumeWorld", { schemaVersion: 1 });
const pause = decodeClockCommand("PauseWorld", { schemaVersion: 1 });

describe("the clock of a world of many places", () => {
  const resumed = transitionTimelineClockPolicy(initial, resume, 100n, 1_000_000n);
  const slowed = transitionTimelineClockPolicy(
    resumed,
    { type: SET_PLACE_SPEED, schemaVersion: 1, speedPercent: 50, placeTime: 100n },
    100n,
    1_000_000n,
  );
  const paused = transitionTimelineClockPolicy(resumed, pause, 100n, 1_010_000n);

  it("stops and starts a slow place with the world and leaves it its own speed", () => {
    const stopped = followedClockPolicy(slowed, paused, 100n);
    expect(stopped).toMatchObject({
      version: slowed.version + 1n,
      running: false,
      simulationAnchor: 600_100n,
      pace: { speedPercent: 50, simulationAnchor: 300_100n },
    });
    expect(clockEarnedSimulationTime(stopped, 9_000_000n)).toBe(300_100n);
    const again = transitionTimelineClockPolicy(paused, resume, 600_100n, 2_000_000n);
    const running = followedClockPolicy(stopped, again, 300_100n);
    expect(clockEarnedSimulationTime(running, 2_010_000n)).toBe(600_100n);
    expect(slowedSpells(running, 2_010_000n)).toEqual({
      times: 2n,
      wallMs: 20_000n,
      since: 2_000_000n,
    });
    // The first place's own speed is not the world's clock.
    const first = { ...paused, pace: slowed.pace! };
    expect(followedClockPolicy(resumed, first, 100n)).not.toHaveProperty("pace");
  });

  it("leaves whoever a place's players keep busy to that place", () => {
    const busy = (personaId: string) => ({
      shared: { start: 100n, busy: [{ personaId, until: 700n }] },
    });
    const here = { ...resumed, ...busy("miller") } as typeof resumed;
    const world = { ...paused, ...busy("ferryman") } as typeof resumed;
    expect(followedClockPolicy(here, world, 100n).shared).toEqual(here.shared);
    expect(followedClockPolicy(resumed, world, 100n)).not.toHaveProperty("shared");
  });

  it("tells every other place of the world's clock, and none of a place's own time", () => {
    const places = ["quay", "beach", "loft"].map((id) => ({ placeId: id, spaces: [id] }));
    const told = (spaceId: string, reason: string) =>
      placeMessages(places, {
        eventId: "change",
        commandId: "control",
        rootActionId: "control",
        type: CLOCK_POLICY_CHANGED,
        spaceId,
        simulationTime: 100n,
        payload: clockChange(reason, resumed, paused),
      } as never).map(({ kind, toPlaceId }) => [kind, toPlaceId]);
    expect(told("quay", "place.clock")).toEqual([
      ["clock", "beach"],
      ["clock", "loft"],
    ]);
    expect(told("beach", "place.clock")).toEqual([]);
    for (const reason of [SET_PLACE_SPEED, "visitor.wait"])
      expect(told("quay", reason)).toEqual([]);
  });
});

describe("committed timeline clock policy", () => {
  it("installs paused with the genesis speed and one-day simulation cap", () => {
    expect(decodeGenesisClockPolicy(genesis)).toEqual(genesis);
    expect(initial).toEqual({
      schemaVersion: 1,
      version: 0n,
      running: false,
      simulationAnchor: 100n,
      wallAnchor: 1_000_000n,
      simulationMillisecondsPerWallMillisecond: 60,
      catchUpCapMs: 86_400_000n,
    });
    expect(clockTarget(initial, 100n, 9_000_000n)).toBe(100n);
    const running = transitionTimelineClockPolicy(initial, resume, 123n, 9_000_000n);
    expect(running).toEqual({
      ...initial,
      version: 1n,
      running: true,
      simulationAnchor: 123n,
      wallAnchor: 9_000_000n,
    });
    expect(clockTarget(running, 123n, 9_000_001n)).toBe(183n);
  });

  it("preserves earned backlog through pause, speed changes and resume without earning paused time", () => {
    const running = transitionTimelineClockPolicy(initial, resume, 100n, 1_000_000n);
    const paused = transitionTimelineClockPolicy(running, pause, 150n, 1_000_010n);
    expect(paused).toEqual({
      ...initial,
      version: 2n,
      simulationAnchor: 700n,
      wallAnchor: 1_000_010n,
    });
    expect(clockTarget(paused, 150n, 2_000_000n)).toBe(150n);
    expect(clockEarnedSimulationTime(paused, 2_000_000n)).toBe(700n);
    const changed = transitionTimelineClockPolicy(
      paused,
      decodeClockCommand("SetClockPolicy", {
        schemaVersion: 1,
        simulationMillisecondsPerWallMillisecond: 2,
        catchUpCapMs: 100n,
      }),
      150n,
      2_000_000n,
    );
    expect(changed).toEqual({
      ...paused,
      version: 3n,
      wallAnchor: 2_000_000n,
      simulationMillisecondsPerWallMillisecond: 2,
      catchUpCapMs: 100n,
    });
    const resumed = transitionTimelineClockPolicy(changed, resume, 150n, 3_000_000n);
    expect(resumed).toEqual({ ...changed, version: 4n, running: true, wallAnchor: 3_000_000n });
    expect(clockEarnedSimulationTime(resumed, 3_000_010n)).toBe(720n);
    expect(clockTarget(resumed, 150n, 3_000_010n)).toBe(250n);
    expect(clockTarget(resumed, 650n, 3_000_010n)).toBe(720n);
    expect(clockTarget(resumed, 720n, 3_000_010n)).toBe(720n);
  });

  it("changes running speed continuously and clamps backwards server time", () => {
    const running = transitionTimelineClockPolicy(initial, resume, 100n, 1_000_000n);
    const changed = transitionTimelineClockPolicy(
      running,
      decodeClockCommand("SetClockPolicy", {
        schemaVersion: 1,
        simulationMillisecondsPerWallMillisecond: 3,
        catchUpCapMs: 1_000n,
      }),
      110n,
      1_000_010n,
    );
    expect(changed).toEqual({
      ...running,
      version: 2n,
      simulationAnchor: 700n,
      wallAnchor: 1_000_010n,
      simulationMillisecondsPerWallMillisecond: 3,
      catchUpCapMs: 1_000n,
    });
    expect(clockTarget(changed, 110n, 1_000_010n)).toBe(700n);
    expect(clockTarget(changed, 110n, 1_000_020n)).toBe(730n);
    expect(clockTarget(changed, 110n, 1_000_000n)).toBe(700n);
    expect(clockTarget(changed, 800n, 1_000_020n)).toBe(800n);
    const backwards = transitionTimelineClockPolicy(changed, resume, 110n, 1_000_000n);
    expect(backwards).toEqual({ ...changed, version: 3n });
    expect(clockTarget(backwards, 110n, 1_000_010n)).toBe(700n);
    expect(transitionTimelineClockPolicy(changed, resume, 800n, 1_000_020n)).toEqual({
      ...changed,
      version: 3n,
      simulationAnchor: 800n,
      wallAnchor: 1_000_020n,
    });
  });

  it("goes back by an undo without lost time to make up, as slow as the place is now", () => {
    const running = transitionTimelineClockPolicy(initial, resume, 100n, 1_000_000n);
    const slow = { speedPercent: 50, simulationAnchor: 100n, wallAnchor: 1_000_000n };
    const slowed = { times: 1n, wallMs: 0n, since: 1_000_000n };
    const back = undoneClockPolicy({ ...running, pace: slow, slowed }, running, 400n, 2_000_000n);
    expect(back.pace).toEqual({ ...slow, simulationAnchor: 400n, wallAnchor: 2_000_000n });
    expect(back.slowed).toEqual(slowed);
    expect(clockEarnedSimulationTime(back, 2_000_010n)).toBe(700n);
    const faster = undoneClockPolicy(running, { ...running, pace: slow, slowed }, 400n, 2_000_000n);
    expect(faster).toEqual({
      ...running,
      version: 2n,
      simulationAnchor: 400n,
      wallAnchor: 2_000_000n,
    });
  });

  it("moves by what play took, and never by the wall, where time moves with play", () => {
    const played = createTimelineClockPolicy({ ...genesis, time: "play" }, 100n, 1_000_000n);
    expect(clockRunsOnItsOwn(played)).toBe(false);
    expect(clockTarget(played, 100n, 9_000_000n)).toBe(100n);
    const watered = playedClockPolicy(played, 180_100n);
    expect(clockTarget(watered, 100n, 1_000_000n)).toBe(180_100n);
    const asleep = playedClockPolicy(watered, 7_000_000n, "sleep-1");
    const wait = { commandId: "sleep-1" };
    expect(asleep).toEqual({ ...played, version: 2n, simulationAnchor: 7_000_000n, wait });
    const roused = { eventId: "rain-1", at: 5_000_000n, text: "Rain." };
    const woken = rousedClockPolicy(asleep, wait, roused);
    expect(clockEarnedSimulationTime(woken, 9_000_000n)).toBe(5_000_000n);
    expect(decodeTimelineClockPolicy(woken)).toEqual(woken);
    // The next act ends the wait, and a fork, where nobody plays, is an ordinary paused clock.
    expect(playedClockPolicy(woken, 5_060_000n)).not.toHaveProperty("wait");
    const { time: _time, ...own } = watered;
    expect(forkedClockPolicy(playedClockPolicy(watered, 180_100n, "wait-1"))).toEqual({
      ...own,
      version: 2n,
      running: false,
    });
  });

  it("takes an act by the kind its length is given for", () => {
    const ask = { characterId: "keeper", action: { kind: "take", objectId: "lamp" } };
    expect(visitorActKind("visitor.ask", ask)).toBe("ask");
    expect(visitorActKind("visitor.use", { use: "feed" })).toBe("feed");
    expect(visitorActKind("visitor.use", { use: "strike" })).toBe("use");
    expect(visitorActKind("visitor.mobility", { action: { kind: "pickup" } })).toBe("pickup");
    expect(visitorActKind("visitor.commons", { action: { kind: "play" } })).toBe("play-piece");
    expect(visitorActKind("visitor.play", { target: "record" })).toBe("play");
    // These hold acts of many kinds, each with its own length, a try is as long as the act it
    // carries, and a wait lasts as asked.
    const mixed = "commons mobility sense try wait".split(" ").map((name) => `visitor.${name}`);
    const others = visitorFamilies.flatMap(({ commands }) => commands);
    for (const type of others.filter((type) => !mixed.includes(type)))
      expect(VISITOR_ACT_KINDS).toContain(visitorActKind(type, {}));
  });

  it("stops earned time at the end of the simulation time range", () => {
    const fastest = transitionTimelineClockPolicy(
      transitionTimelineClockPolicy(
        initial,
        decodeClockCommand("SetClockPolicy", {
          schemaVersion: 1,
          simulationMillisecondsPerWallMillisecond: 1_000_000,
          catchUpCapMs: SPATIAL_MAX_TIME,
        }),
        100n,
        1_000_000n,
      ),
      resume,
      100n,
      1_000_000n,
    );
    const end = 1_000_000n + SPATIAL_MAX_TIME / 1_000_000n + 1n;
    expect(clockEarnedSimulationTime(fastest, end)).toBe(SPATIAL_MAX_TIME);
    expect(clockTarget(fastest, 100n, end)).toBe(SPATIAL_MAX_TIME);
  });
});

describe("a wait's steps", () => {
  const wait = { commandId: "sleep" };
  const clockPolicy = { ...initial, time: "play", simulationAnchor: 1_000n, wait };
  const roused = (at: bigint[], to: bigint, through?: bigint, clock: object = clockPolicy) =>
    rousedIn(
      { clockPolicy: clock } as never,
      { rousing: [{ event: "weather.changed", text: "Rain." }] } as never,
      at.map((simulationTime) => ({
        type: "weather.changed",
        payload: {},
        simulationTime,
      })) as unknown as WorldSemanticEvent[],
      { from: 100n, to, through },
    );

  it("never pass what rouses the player, nor stop in chunks before their end", () => {
    // The advance is taken again, only as far as the event or as its first chunk got.
    expect(() => roused([400n, 300n], 900n, 900n)).toThrow(expect.objectContaining({ at: 300n }));
    expect(() => roused([], 500n, 900n)).toThrow(expect.objectContaining({ at: 500n }));
    expect(roused([300n], 300n, 300n)).toMatchObject({ index: 0, text: "Rain." });
    // More decisions than a chunk holds, all due at once, can't be cut shorter.
    expect(roused([], 100n, 900n)).toBeUndefined();
    // At the wait's own end there is nothing left to cut short.
    expect(roused([1_000n], 1_000n, 1_000n)).toBeUndefined();
    expect(roused([300n], 900n, 900n, { ...clockPolicy, wait: undefined })).toBeUndefined();
  });
});

describe("late choices", () => {
  it("are asked for one at a time, kept until a step has recorded them, and used by no other", async () => {
    const kept = new Map<string, HeldChoice | null>();
    const asked: Promise<void>[] = [];
    const calls: string[] = [];
    let left = 1;
    const ask: UtilityPick = async ({ record }) => {
      const affordable = left > 0;
      await Promise.resolve();
      if (!affordable) return null;
      left -= 1;
      calls.push(record.actorId);
      return "stay";
    };
    const receipts = new Map<string, readonly { record: object }[]>();
    // Each step has a new owner, as after a restart.
    const step = (commandId = "first") => {
      const pick = new LateChoices((work) => void asked.push(work), {
        get: async (actorId) => kept.get(actorId),
        put: async (actorId, held) => void kept.set(actorId, held),
      }).pick(ask, { commandId, recordedBy: async (taker) => receipts.get(taker) as never });
      const of = (actorId: string) =>
        pick({ record: { actorId, options: [{ key: "stay" }] } } as never);
      return { pick, of };
    };
    const first = step();
    expect(await Promise.all([first.of("ada"), first.of("bob")])).toEqual([null, null]);
    await Promise.all(asked);
    // The first call spent the step's budget before the second asked what was left.
    expect(calls).toEqual(["ada"]);

    // A step that never commits leaves the answer for the one that does.
    left = 2;
    expect(await step("lost").of("ada")).toBe("stay");
    const next = step("next");
    expect(await next.of("ada")).toBe("stay");
    // Nobody asks again before that: a newer answer would replace the one a retry has to find.
    await Promise.all(asked);
    expect(calls).toEqual(["ada"]);
    await next.pick.recorded?.([{ record: { actorId: "ada", status: "picked" } } as never]);
    expect([...kept.values()]).toEqual([null]);
    await Promise.all(asked);
    expect(calls).toEqual(["ada", "ada"]);
    // An answer another owner's step recorded is only forgotten, and the next step asks.
    await step().pick.recorded?.([{ record: { actorId: "ada", status: "invalid" } } as never]);
    left = 1;
    expect(await step().of("ada")).toBeNull();
    await Promise.all(asked);

    // The owner is lost once this step committed: its receipt says whose answers it used up.
    expect(await step("done").of("ada")).toBe("stay");
    receipts.set("done", [{ record: { actorId: "ada", status: "unavailable" } }]);
    expect(await step("later").of("ada")).toBe("stay");
    receipts.set("later", [{ record: { actorId: "ada", status: "picked" } }]);
    const calledBefore = calls.length;
    left = 1;
    expect(await step("last").of("ada")).toBeNull();
    await Promise.all(asked);
    expect(calls).toHaveLength(calledBefore + 1);
  });
});
