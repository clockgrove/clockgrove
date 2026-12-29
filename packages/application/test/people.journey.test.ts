// test-tier: 0
// test-seconds: 3
// test-claim: the recorded inputs of a lift playtest and of a know-how playtest, sent as visitors' own
//   acts to a living world, give what the private game gave: two lift, carry and set down a chest as one
//   act, and what is read or worked out is taught on by one act to visitors and characters; work tires a
//   visitor until world time rests them; each act's journal replays to the same state; and residents
//   perceive a lift once, naming bearers only in sight. Silent gestures need sight too.
//   Pack rules govern bodies while players step out. An unseen resident gets both lift replies.

import { decodePerceptionRecorded, describePerception } from "@clockgrove/contracts";
import { personaHolder } from "@clockgrove/domain";
import { decideVisitorAction, knownTo } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  KNOW_HOW_PLAYTEST,
  LIFT_PLAYTEST,
} from "../../simulator/test/fixtures/people-playtests.js";
import { swingTest } from "../../simulator/test/fixtures/skill-test.js";
import { createTimelineClockPolicy, visitorView } from "../src/index.js";
import {
  living,
  PERCEPTION,
  PLAYERS,
  type Player,
  type Policy,
  QUESTION,
} from "./living-lighthouse.js";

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

/** The clock of a world whose time moves with play, at `now`. */
const playClock = (now: bigint, epoch = now) =>
  createTimelineClockPolicy(
    {
      epoch: epoch as never,
      wallEpoch: "1970-01-01T00:00:00.000Z",
      simulationMillisecondsPerWallMillisecond: 1,
      decisionIntervalMs: 100n,
      time: "play",
    },
    now as never,
    0n,
  );

/** The same, where the master goes after whoever they notice. */
const pursued = (policy: Policy) => {
  const lifts = lifting(policy);
  const entities = lifts.entities.map((entity) =>
    entity.id === "beacon.master" ? { ...entity, pursuitMs: 3000 } : entity,
  );
  return { ...lifts, entities };
};

it("charges both bearers from when the other bearer is free", async () => {
  const world = await living(lifting, CARRIED);
  for (const who of ["ada", "bo"] as const) await world.join(who);
  await world.play(LIFT_PLAYTEST.ask);
  await world.play(LIFT_PLAYTEST.accept);
  const start = world.now();
  world.later(60000n);
  const now = world.now();
  const { clock } = await world.act(
    "ada",
    "visitor.move",
    { exit: "north" },
    {
      ...playClock(now, start),
      shared: { start, busy: [{ personaId: PLAYERS.bo, until: now }] },
    },
  );
  const until = now + 60000n;
  expect(clock?.simulationAnchor).toBe(until);
  expect(clock?.shared).toEqual({
    start: now,
    busy: [PLAYERS.bo, PLAYERS.ada].map((personaId) => ({ personaId, until })),
  });
});

it("keeps a body live, removes it from play or follows a named friend under the pack rule", async () => {
  for (const mode of ["live", "out", "follow"]) {
    const world = await living((policy) => ({ ...lifting(policy), steppedOutBody: mode }), CARRIED);
    await world.join("ada");
    await world.join("bo");
    if (mode === "out") {
      await world.play(LIFT_PLAYTEST.ask);
      await world.play(LIFT_PLAYTEST.accept);
      expect(world.lifts()).toMatchObject([{ up: true }]);
    }
    world.stepOut(mode === "follow" ? "ada" : undefined);
    const bo = world.body("bo")!;
    expect(bo.steppedOut?.mode).toBe(mode);
    if (mode === "out") {
      expect(world.lifts()).toBeUndefined();
      expect(visitorView(world.state(), world.body("ada")!, []).beside).toEqual([]);
      expect(
        visitorView(world.state(), { ...bo, watchesFrom: world.body("ada")!.spaceId! }, []),
      ).toMatchObject({
        anchor: null,
        beside: [],
        possessions: [],
        senses: { burning: [], discoveries: [], crossings: [] },
      });
      expect((await world.play(LIFT_PLAYTEST.ask)).code).toBe("not-present");
      expect(
        decideVisitorAction(world.policy, bo.spaceId, { kind: "move", exit: "north" }),
      ).toMatchObject({ ok: false, code: "not-joined" });
    }
    await world.play(LIFT_PLAYTEST.north);
    expect(world.body("ada")?.spaceId).toBe("beacon.gallery");
    expect(world.body("bo")?.spaceId).toBe(
      mode === "out" ? null : mode === "follow" ? "beacon.gallery" : "beacon.hall",
    );
    expect(world.body("bo")?.steppedOut?.mode).toBe(mode);
    world.back();
    expect(world.body("bo")?.steppedOut).toBeUndefined();
    expect(world.body("bo")?.standing).toBeUndefined();
    expect(world.body("bo")?.spaceId).toBe(mode === "follow" ? "beacon.gallery" : "beacon.hall");
    if (mode === "out") {
      await world.act("bo", "visitor.mobility", {
        action: { kind: "pickup", objectId: "beacon.hammer" },
      });
      expect(world.thing("beacon.hammer")?.heldBy).toEqual({
        kind: "persona",
        personaId: PLAYERS.bo,
      });
      world.stepOut();
      expect(world.thing("beacon.hammer")?.heldBy).toBeUndefined();
    }
  }
});

it("tells a helper's reply from what else the asker's own act holds", async () => {
  const world = await living(pursued, CARRIED);
  await world.join("ada");
  await world.join("bo");
  const instruction = { kind: "lift", personaId: PLAYERS.bo, objectId: "beacon.chest" };
  const agreed = await world.act("ada", "visitor.stand", { instruction });
  world.stepOut();
  world.forget();
  const asked = await world.act("bo", "visitor.commons", {
    action: { kind: "lift", objectId: "beacon.chest", personId: PLAYERS.ada },
  });
  const { events, stableResult, privateResponses } = asked.append;
  const [act, cause] = [events[1]!.eventId, agreed.append.events[0]!.eventId];
  const { ada, bo } = PLAYERS;
  expect(events.map((e) => [e.type, e.attribution.personaId, e.causationId])).toEqual([
    ["visitor.standing", bo, undefined],
    ["lift.asked", bo, undefined],
    ["lift.answered", ada, cause],
    ["lift.raised", ada, cause],
    ["pursuit.found", bo, act],
    ["visitor.standing", ada, cause],
  ]);
  expect(stableResult).toMatchObject({ eventCount: 2 });
  // Whoever goes after them, too, saw the chest go up.
  expect(asked.perceived).toEqual([["beacon.master", "lift.raised", [bo, ada]]]);
  expect(privateResponses).toEqual([2, 3, 5].map((index) => events[index]!.eventId));
});

it("judges a follower's step by who may notice it, and by the step itself", async () => {
  const follow = async (perception: object) => {
    const world = await living(pursued, CARRIED, {}, perception);
    for (const who of ["bo", "ada"] as const) {
      await world.join(who);
      await world.act(who, "visitor.move", { exit: "north" });
    }
    const instruction = { kind: "follow", personaId: PLAYERS.ada };
    const { append } = await world.act("bo", "visitor.stand", { instruction });
    const { events } = (await world.act("ada", "visitor.move", { exit: "south" })).append;
    const cause: string = append.events[0]!.eventId;
    return events.map((e) => [e.type, e.causationId === cause ? "told to" : e.causationId]);
  };
  const steps = [
    ["VisitorTransition", undefined],
    ["VisitorTransition", "told to"],
  ];
  expect(await follow({ ...PERCEPTION, actors: [] })).toEqual(steps);
  expect(await follow(PERCEPTION)).toEqual([...steps, ["pursuit.found", "act-6:event:1"]]);
});

it("numbers a timed act's events alike whether or not anyone goes after its player", async () => {
  const ids = async (edit: (policy: Policy) => object) => {
    const world = await living(edit, CARRIED);
    await world.join("bo");
    const { append } = await world.act(
      "bo",
      "visitor.move",
      { exit: "north" },
      playClock(world.now()),
    );
    const hunted = append.events.filter(({ type }) => type.startsWith("pursuit."));
    const rest = append.events.filter((event) => !hunted.includes(event));
    return { hunted: hunted.length, ids: rest.map(({ eventId }) => eventId) };
  };
  const { ids: alone } = await ids(lifting);
  expect(await ids(pursued)).toEqual({ hunted: 1, ids: alone });
});

it("lets a pursuer go after others once another player takes whom it found out of play", async () => {
  const edit = (policy: Policy) => ({ ...pursued(policy), steppedOutBody: "out" });
  const world = await living(edit, CARRIED);
  await world.join("bo");
  await world.join("ada");
  expect(world.trail()).toMatchObject({ personaId: PLAYERS.bo, status: "found" });
  const { bo: peer } = PLAYERS;
  const clock = playClock(world.now());
  const left = await world.act("ada", "visitor.stand", { stepOut: true, peer }, clock);
  expect(left.types).toEqual(["visitor.standing", "pursuit.lost", "pursuit.found"]);
  expect(world.trail()).toMatchObject({ personaId: PLAYERS.ada, status: "found" });
});

const mortal = (policy: Pick<Policy, "game">) => ({
  playerNeeds: {},
  game: { ...policy.game, harm: true },
});

async function die(world: Awaited<ReturnType<typeof living>>, who: Player) {
  world.critical(who);
  const action = { kind: "fatal", agree: ["harm", "fatal"] };
  const warning = await world.act(who, "visitor.care", { action });
  await world.act(who, "visitor.care", { action, confirmCommandId: warning.commandId });
  expect(world.body(who)?.needs?.diedBy).toBeDefined();
}

it.each(["standing", "pending", "raised"])(
  "releases a %s lift when a player dies",
  async (phase) => {
    const world = await living((policy) => ({ ...lifting(policy), ...mortal(policy) }), CARRIED);
    await world.join("ada");
    await world.join("bo");
    if (phase === "standing") {
      const instruction = { kind: "lift", personaId: PLAYERS.ada, objectId: "beacon.chest" };
      await world.act("bo", "visitor.stand", { instruction });
      expect(world.body("bo")?.standing).toMatchObject({ instruction });
      await die(world, "bo");
      expect(world.body("bo")?.standing).toBeUndefined();
    } else {
      await world.play(LIFT_PLAYTEST.ask);
      if (phase === "raised") await world.play(LIFT_PLAYTEST.accept);
      expect(world.lifts()?.[0]?.bearers).toHaveLength(phase === "raised" ? 2 : 1);
      await die(world, phase === "raised" ? "bo" : "ada");
    }
    expect(world.lifts()).toBeUndefined();
  },
);

it.each(["stepped out", "died"])(
  "lets the players in play settle an account without one who %s",
  async (departure) => {
    const told = {
      ...{ id: "told", name: "Told", how: "Give the account.", says: "The account holds." },
      ...{ result: "win", when: { is: "account-held" } },
    };
    const about = {
      id: "visits",
      name: "Visits",
      about: "Tell what happened.",
      question: QUESTION,
    };
    const rules = { start: { on: "players" }, players: { min: 1, max: 2 }, endings: [told] };
    const world = await living((policy) => ({
      ...policy,
      ...(departure === "died" && mortal(policy)),
      games: [{ ...about, ...rules }],
    }));
    const play = (who: Player, action: object) => world.act(who, "visitor.commons", { action });
    for (const who of ["ada", "bo"] as const) await world.join(who);
    await play("ada", { kind: "game-start", game: "visits" });
    const { gameId } = world.state().games!.open[0]!;
    await play("ada", { kind: "game-invite", gameId, personaId: PLAYERS.bo });
    await play("bo", { kind: "game-join", gameId });
    const answers = [{ answer: "bo", citation: "seen" }];
    await play("ada", { kind: "game-account", gameId, answers });
    expect(world.state().games!.open[0]).toMatchObject({ pending: { confirmations: [{}] } });
    if (departure === "died") await die(world, "bo");
    else world.stepOut();
    await play("ada", { kind: "game-account", gameId, answers });
    expect(world.state().games).toMatchObject({ open: [], ended: [{ ending: "told" }] });
  },
);

it("ends an offer once whoever would hand its goods over steps out of play", async () => {
  const edit = (policy: Policy) => ({ ...policy, steppedOutBody: "out" });
  const world = await living(edit, CARRIED, {}, PERCEPTION, undefined, true);
  await world.join("ada");
  await world.join("bo");
  const pickup = (who: Player, objectId: string) =>
    world.act(who, "visitor.mobility", { action: { kind: "pickup", objectId } });
  await pickup("bo", "beacon.hammer");
  world.offer({
    ...{ tradeId: "swap", personaId: PLAYERS.ada, toPersonaId: PLAYERS.bo },
    ...{ give: { objectId: "beacon.hammer" }, want: { objectId: "beacon.hammer" } },
  });
  const left = await world.act("bo", "visitor.stand", { stepOut: true }, playClock(world.now()));
  expect(left.types).toContain("trade.lapsed");
  expect(world.state().trades).toEqual([]);
  expect(world.body("bo")?.spaceId).toBeNull();
});

it("keeps following after a rousing event while stepped out", async () => {
  const world = await living(
    (policy) => ({
      ...lifting(policy),
      steppedOutBody: "follow",
      rousing: [{ event: "lift.asked", text: "Someone needs help." }],
    }),
    CARRIED,
  );
  await world.join("ada");
  await world.join("bo");
  world.stepOut("ada");
  expect((await world.play(LIFT_PLAYTEST.ask)).types).toEqual(["lift.asked"]);
  await world.play(LIFT_PLAYTEST.north);
  expect(world.body("bo")?.spaceId).toBe("beacon.gallery");
});

it("steps out live when no leader is named or the leader has left the room", async () => {
  const world = await living(
    (policy) => ({ ...lifting(policy), steppedOutBody: "follow" }),
    CARRIED,
  );
  await world.join("bo");
  world.stepOut();
  expect(world.body("bo")?.steppedOut).toEqual({ mode: "live", cause: "departure" });
  world.back();
  await world.join("ada");
  await world.play(LIFT_PLAYTEST.north);
  expect(world.body("ada")?.spaceId).toBe("beacon.gallery");
  world.stepOut("ada");
  expect(world.body("bo")?.steppedOut).toEqual({ mode: "live", cause: "departure" });
  expect(world.body("bo")?.standing).toBeUndefined();
  world.back();
  expect(world.body("bo")?.steppedOut).toBeUndefined();
  expect(world.body("bo")?.spaceId).toBe("beacon.hall");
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
    ["beacon.master", "lift.carried", both],
    ["beacon.pilot", "lift.carried", both],
  ]);
  // Both know it as the act that left the world as it is, wherever they saw it from.
  expect(north.atRevisions).toEqual([north.revision, north.revision]);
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

it("leads nobody where a role of theirs keeps what they bear from going", async () => {
  const kept = (policy: Policy) => {
    const { mobility, ...rest } = lifting(policy);
    const binding = { policyId: "no-carrying-out", policyVersion: "1", scopeType: "role" };
    const denies = { ...binding, scopeId: "indoors", rules: { crossSpace: "deny" } };
    return { ...rest, mobility: { ...mobility, bindings: [...mobility.bindings, denies] } };
  };
  const { ask, accept, north } = LIFT_PLAYTEST;
  const world = await living(kept, CARRIED, { [PLAYERS.bo]: ["indoors"] });
  await world.join("ada");
  await world.join("bo");
  for (const input of [ask, accept]) await world.play(input);
  expect((await world.play(north)).code).toBe("policy-denied");
  expect(world.body("ada")).toMatchObject({ spaceId: "beacon.hall" });
});

it("leaves an agreed lift pending when another member with the helper’s persona holds the chest", async () => {
  const world = await living(lifting, CARRIED);
  await world.join("ada");
  await world.join("bo");
  const objectId = "beacon.chest";
  world.openGame({
    gameId: "valleys-1",
    game: "valleys",
    invited: [],
    sides: [
      {
        id: "north",
        name: "North",
        capacity: 2,
        holds: { things: [objectId] },
        onAbandon: { kind: "hold" },
      },
    ],
    players: [
      {
        principalId: "other",
        worldMembershipId: "other-member",
        personaId: PLAYERS.bo,
        sideId: "north",
        status: "playing",
        agrees: false,
        score: 0,
        awarded: [],
      },
    ],
  });
  expect(
    (
      await world.act("bo", "visitor.stand", {
        instruction: { kind: "lift", personaId: PLAYERS.ada, objectId },
      })
    ).types,
  ).toEqual(["visitor.standing"]);
  expect((await world.play(LIFT_PLAYTEST.ask)).types).toEqual(["lift.asked"]);
  expect(world.lifts()).toMatchObject([{ up: false }]);
  expect(await world.play(LIFT_PLAYTEST.accept)).toMatchObject({ code: "not-yours", types: [] });
});

it("takes up another's thing between several only by a yes to them all that stands when it goes up", async () => {
  const objectId = "beacon.chest";
  const owner = { kind: "persona", personaId: PLAYERS.bo } as never;
  const world = await living(lifting, CARRIED, {}, PERCEPTION, {
    schemaVersion: 1,
    belongings: [{ objectId, owner }],
  });
  for (const who of ["ada", "bo", "cal"] as const) await world.join(who);
  const say = (who: Player, kind: string, more: object = {}) =>
    world.act(who, "visitor.commons", { action: { kind, ...more } });
  const allow = (to: Player, kind = "own-allow") => say("bo", kind, { objectId, to: PLAYERS[to] });
  const ask = (who: Player) => say("ada", "lift", { objectId, personId: PLAYERS[who] });
  const agree = (who: Player) =>
    say(who, "accept", { personId: PLAYERS.ada, help: "lift", objectId });
  expect((await allow("ada")).refusal).toBeUndefined();
  expect(await ask("cal")).toMatchObject({ code: "not-yours", types: [] });
  await allow("cal");
  expect((await ask("cal")).types).toEqual(["lift.asked"]);
  await allow("cal", "own-disallow");
  expect(await agree("cal")).toMatchObject({ code: "not-yours", types: [] });
  await allow("cal");
  expect((await agree("cal")).types).toEqual(["lift.answered", "lift.raised"]);
  await say("cal", "let-go");

  // Its owner lifting it with them is a yes, and a character asks for one by its own rule too.
  await allow("ada", "own-disallow");
  await ask("bo");
  expect((await agree("bo")).types).toEqual(["lift.answered", "lift.raised"]);
  await world.play(LIFT_PLAYTEST.north);
  await say("ada", "let-go");
  expect(
    await world.act("beacon.pilot", "character.lift", { objectId, personId: PLAYERS.ada }),
  ).toMatchObject({ refusal: { check: "ownership.consent@1" }, types: [] });
});

function climbGame() {
  const tests = [{ ...swingTest, act: { kind: "moved", spaceId: "beacon.gallery" } }];
  const top = { id: "top", name: "Top", how: "Climb.", says: "You are up.", result: "win" };
  return {
    ...{ id: "climb", name: "Climb", about: "Up.", players: { min: 1, max: 2 }, tests },
    start: { on: "players" },
    endings: [{ ...top, when: { is: "player-in", space: "beacon.tower" } }],
  };
}

it("takes what several bear along by a test of skill, as by a plain step", async () => {
  const game = climbGame();
  const world = await living((policy) => ({ ...lifting(policy), games: [game] }), CARRIED);
  for (const who of ["ada", "bo"] as const) await world.join(who);
  await world.act("ada", "visitor.commons", { action: { kind: "game-start", game: "climb" } });
  for (const input of [LIFT_PLAYTEST.ask, LIFT_PLAYTEST.accept]) await world.play(input);
  const step = { type: "visitor.move", action: { exit: "north" } };
  const went = await world.act("ada", "visitor.try", { gameId: "game-1", result: "good", ...step });
  expect(went.types).toEqual(["lift.carried", "visitor.commons"]);
  expect(world.body("bo")).toMatchObject({ spaceId: "beacon.gallery" });
});

it("lets whoever could hear a lift from both rooms know all of it that either told them", async () => {
  const { ask, accept, north } = LIFT_PLAYTEST;
  const heard = {
    ...PERCEPTION,
    modalities: { "lift.carried": "sound" },
    soundExits: { "beacon.hall": ["beacon.gallery"], "beacon.gallery": ["beacon.hall"] },
  };
  const world = await living(lifting, CARRIED, {}, heard);
  await world.join("ada");
  await world.join("bo");
  for (const input of [ask, accept]) await world.play(input);
  // One is in the room they left, the other in the one they came to; each hears the other faintly.
  const both = [PLAYERS.ada, PLAYERS.bo];
  expect((await world.play(north)).perceived).toEqual([
    ["beacon.master", "lift.carried", both],
    ["beacon.pilot", "lift.carried", both],
  ]);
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
  const read = await world.play(play.read);
  expect(read).toMatchObject({ learned: ["simple-locks"] });
  expect(read.told.map((e) => e.payload)).toEqual([
    {
      person: { kind: "persona", personaId: PLAYERS.ana },
      knowHow: LOCKS.id,
      by: { kind: "read", objectId: "beacon.chest" },
    },
  ]);
  expect(world.body("ana")).not.toHaveProperty("lessons");
  expect(knownTo(world.policy, world.state(), personaHolder(world.body("ana")!.personaId))).toEqual(
    [{ id: LOCKS.id, name: LOCKS.name }],
  );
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

it("answers an unseen resident by the invitation to this player", async () => {
  const world = await living((policy) => ({
    ...lifting(policy),
    spaces: lifting(policy).spaces.map((room) => ({ ...room, dark: true })),
    entities: policy.entities.map((entity) =>
      entity.id === "beacon.master" ? { ...entity, manner: { heeds: ["lift"] } } : entity,
    ),
  }), CARRIED);
  await world.join("ada");
  let previous: string | undefined;
  for (const kind of ["decline", "accept"]) {
    const asked = await world.act("beacon.master", "character.lift", {
      objectId: "beacon.chest", personId: PLAYERS.ada,
    });
    expect(asked.types).toEqual(["lift.asked"]);
    const request = "pending-lift-" + world.lifts()![0]!.invitations![0]!.revision;
    const answer = (id: string) => world.act("ada", "visitor.commons", {
      action: { kind, personId: id, help: "lift", objectId: id },
    });
    if (previous) expect((await answer(previous)).types).toEqual([]);
    const result = await answer(request);
    expect(result.refusal).toBeUndefined();
    expect(result.types).toEqual(kind === "decline"
      ? ["lift.answered"] : ["lift.answered", "lift.raised"]);
    previous = request;
  }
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

  // Sent on an errand, it asks nobody to lift: it would walk away from the thing.
  const sent = await living((policy) => {
    const rules = lifting(policy);
    const entities = rules.entities.map((entity) =>
      entity.id === "beacon.pilot" ? { ...entity, manner: { heeds: ["lift", "go"] } } : entity,
    );
    return { ...rules, entities };
  }, CARRIED);
  await sent.join("ada");
  await sent.join("bo");
  for (const input of [LIFT_PLAYTEST.ask, LIFT_PLAYTEST.accept, LIFT_PLAYTEST.north])
    await sent.play(input);
  await sent.play(LIFT_PLAYTEST.letGo);
  const order = {
    characterId: "beacon.pilot",
    place: "beacon.hall",
    task: { kind: "find", objectId: "beacon.hammer" },
    word: "return",
  };
  expect((await sent.act("ada", "visitor.order", order)).code).toBeUndefined();
  expect((await sent.act("beacon.pilot", "character.lift", chest)).code).toBe(
    "precondition-failed",
  );
});

it("clears outstanding work only on warm rest in a declared room", async () => {
  const world = await living(
    knowing({ tiredness: { limit: 3, restMs: 600000, warm: ["beacon.gallery"] } }),
    CARRIED,
  );
  await world.join("ada");
  for (const kind of ["pickup", "drop", "pickup"])
    await world.act("ada", "visitor.mobility", { action: { kind, objectId: "beacon.hammer" } });
  const until = world.now() + 1200000n;
  expect(world.body("ada")?.tiredUntil).toBe(until);
  const wait = () => world.act("ada", "visitor.wait", { minutes: 1 }, playClock(world.now()));
  expect((await wait()).code).toBeUndefined();
  expect(world.body("ada")?.tiredUntil).toBe(until);
  await world.act("ada", "visitor.move", { exit: "north" });
  expect(world.body("ada")?.tiredUntil).toBe(until);
  expect((await wait()).types).toEqual(["ClockPolicyChanged", "person.worked"]);
  expect(world.body("ada")?.tiredUntil).toBe(world.now());
  expect((await wait()).types).toEqual(["ClockPolicyChanged"]);
  await world.act("ada", "visitor.mobility", {
    action: { kind: "drop", objectId: "beacon.hammer" },
  });
  await world.act("ada", "visitor.mobility", {
    action: { kind: "pickup", objectId: "beacon.hammer" },
  });
  await world.join("bo");
  const pending = await wait();
  expect(world.body("ada")?.tiredUntil).toBe(world.now() + 600000n);
  expect((await world.act("bo", "visitor.wait", { allowSkip: true }, pending.clock)).types).toEqual(
    ["ClockPolicyChanged", "person.worked"],
  );
  expect(world.body("bo")?.tiredUntil).toBeUndefined();
  expect(world.body("ada")?.tiredUntil).toBe(world.now());
});

it("reports the learner's own learning sources without naming teachers or objects", async () => {
  const world = await living(
    knowing({
      knowHow: [
        { ...LOCKS, teaching: "shown" },
        { ...GLASS, teaching: "told" },
        {
          opens: LOCKS.opens,
          id: "instruct",
          name: "instructing",
          workedOutBy: { kind: "act", act: "teach" },
        },
      ],
    }),
  );
  const play = KNOW_HOW_PLAYTEST;
  await world.join("ana");
  await world.join("bo");
  const known = (who: Player) =>
    knownTo(world.policy, world.state(), personaHolder(world.body(who)!.personaId));
  await world.play(play.read);
  await world.play(play.hammer);
  await world.play(play.strike);
  expect(known("ana")).toEqual([
    { id: LOCKS.id, name: LOCKS.name, source: "read" },
    { id: GLASS.id, name: GLASS.name, source: "worked-out" },
  ]);
  expect(known("bo")).toEqual([]);
  await world.play(play.toBo);
  await world.play(play.anaNorth);
  await world.play(play.boNorth);
  await world.play(play.toPilot);
  await world.play(play.fromPilot);
  expect(known("bo")).toEqual([
    { id: LOCKS.id, name: LOCKS.name, source: "shown" },
    { id: GLASS.id, name: GLASS.name, source: "told" },
  ]);
});

it("teaches practice by act only on first success and only to the actor", async () => {
  const world = await living(
    knowing({
      knowHow: [
        { ...LOCKS, workedOutBy: { kind: "act", act: "pickup" } },
        { ...GLASS, workedOutBy: { kind: "act", act: "move" } },
      ],
    }),
    CARRIED,
  );
  await world.join("ada");
  await world.join("bo");
  const pickup = (who: Player) =>
    world.act(who, "visitor.mobility", { action: { kind: "pickup", objectId: "beacon.hammer" } });
  expect(await pickup("ada")).toMatchObject({ learned: [LOCKS.id] });
  expect((await pickup("bo")).code).toBeDefined();
  expect(world.body("bo")?.knowHow).toBeUndefined();
  expect(await world.act("ada", "visitor.move", { exit: "north" })).toMatchObject({
    learned: [GLASS.id],
  });
  expect((await world.act("ada", "visitor.move", { exit: "south" })).types).not.toContain(
    "person.learned",
  );
  expect(world.body("ada")?.lessons).toEqual([
    { id: LOCKS.id, source: "worked-out" },
    { id: GLASS.id, source: "worked-out" },
  ]);
});

it("awards practice by act only when a skill claim performs the move", async () => {
  const world = await living(
    knowing({
      games: [climbGame()],
      knowHow: [{ ...GLASS, workedOutBy: { kind: "act", act: "move" } }],
    }),
    CARRIED,
  );
  await world.join("ada");
  await world.act("ada", "visitor.commons", { action: { kind: "game-start", game: "climb" } });
  const step = (result: string) =>
    world.act("ada", "visitor.try", {
      gameId: "game-1",
      result,
      type: "visitor.move",
      action: { exit: "north" },
    });
  expect(await step("poor")).toMatchObject({ skill: { happens: false } });
  expect(world.body("ada")?.knowHow).toBeUndefined();
  expect(await step("good")).toMatchObject({ learned: [GLASS.id] });
});

it.each(["join", "leave", "fatal"])("grants pending warm rest on %s", async (release) => {
  const world = await living(
    (policy) => ({
      ...knowing({ tiredness: { limit: 3, restMs: 600000, warm: ["beacon.gallery"] } })(policy),
      ...mortal(policy),
    }),
    CARRIED,
  );
  await world.join("ada");
  await world.join("bo");
  for (const kind of ["pickup", "drop"])
    await world.act("ada", "visitor.mobility", { action: { kind, objectId: "beacon.hammer" } });
  await world.act("ada", "visitor.move", { exit: "north" });
  const pending = await world.act("ada", "visitor.wait", { minutes: 1 }, playClock(world.now()));
  expect(world.body("ada")?.tiredUntil).toBe(world.now() + 600000n);
  const releaseWait = async () => {
    if (release === "join")
      return world.act("bo", "visitor.join", { allowSkip: true }, pending.clock);
    if (release === "leave") return world.act("bo", "visitor.leave", {}, pending.clock);
    world.critical("bo");
    const action = { kind: "fatal", agree: ["harm", "fatal"] };
    const warning = await world.act("bo", "visitor.care", { action }, pending.clock);
    return world.act(
      "bo",
      "visitor.care",
      { action, confirmCommandId: warning.commandId },
      pending.clock,
    );
  };
  const released = await releaseWait();
  expect(released.clock?.simulationAnchor).toBe(world.now() + 60000n);
  expect(released.types).toContain("person.worked");
  expect(world.body("ada")?.tiredUntil).toBe(world.now());
});

it("limits resident accounts of shared loads and silent gestures to their senses", async () => {
  for (const mode of ["blind", "dark", "deafblind", "lit", "heard", "deaf"]) {
    const sees = mode === "lit" || mode === "deaf";
    const facts = ["beacon.keeper-kind", "beacon.pilot-kind"].map((subject) => ({
      subject,
      fact: "senses",
      status: "confirmed",
      value:
        mode === "blind" || mode === "heard"
          ? ["hearing"]
          : mode === "deafblind"
            ? ["touch"]
            : mode === "deaf"
              ? ["sight"]
              : ["hearing", "sight"],
    }));
    const world = await living(
      (policy) => {
        const map = lifting(policy);
        return {
          ...map,
          games: [climbGame()],
          spaces: map.spaces.map((room) =>
            mode === "dark"
              ? { ...room, dark: true, exits: room.exits.map((exit) => ({ ...exit, lit: true })) }
              : room,
          ),
        };
      },
      [...CARRIED, ...facts],
      {},
      mode === "heard"
        ? { ...PERCEPTION, modality: "sound" }
        : mode === "deaf"
          ? {
              ...PERCEPTION,
              modalities: {
                "lift.raised": "sound",
                "lift.carried": "sound",
                "lift.set-down": "sound",
              },
            }
          : PERCEPTION,
    );
    await world.join("ada");
    await world.join("bo");
    const look = await world.act("ada", "visitor.examine", { target: "here" });
    expect(look.types).toContain("visitor.examined");
    const witnesses = sees ? ["beacon.master"] : [];
    expect(look.perceived).toEqual(witnesses.map((id) => [id, "visitor.examined", undefined]));
    await world.act("ada", "visitor.commons", { action: { kind: "game-start", game: "climb" } });
    const miss = await world.act("ada", "visitor.try", {
      gameId: "game-1",
      result: "poor",
      type: "visitor.move",
      action: { exit: "north" },
    });
    expect(miss).toMatchObject({ skill: { happens: false } });
    // A game can defer the perception fold. Recovery reads the witnesses from the miss.
    expect(miss.events).toContainEqual(
      expect.objectContaining({
        payload: expect.objectContaining({ miss: expect.objectContaining({ witnesses }) }),
      }),
    );
    const { ask, accept, north, letGo } = LIFT_PLAYTEST;
    expect((await world.play(ask)).types).toContain("lift.asked");
    const observe = async (
      act: typeof accept | typeof north | typeof letGo,
      type: string,
      rooms: string[],
    ) => {
      const result = await world.play(act);
      expect(result.types).toContain(type);
      const records = result.append.perceptions?.perceptions ?? [];
      const expected =
        mode === "deafblind"
          ? []
          : rooms.map((room) => (room === "hall" ? "beacon.master" : "beacon.pilot"));
      expect(result.perceived).toEqual(
        expected.map((id) => [id, type, sees ? [PLAYERS.ada, PLAYERS.bo] : undefined]),
      );
      if (sees) {
        expect(
          records.map(({ draft }) => decodePerceptionRecorded(draft.payload).modality),
        ).toEqual(rooms.map(() => "sight"));
      } else {
        expect(records).toHaveLength(expected.length);
        for (const [i, { draft }] of records.entries()) {
          const heard = decodePerceptionRecorded(draft.payload);
          expect(heard.modality).toBe("sound");
          expect(heard.perceived).toEqual({
            spaceId: `beacon.${rooms[i]}`,
            regionIds: [],
            simulationTime: expect.any(Number),
          });
          if (!heard.perceived || heard.detailLevel !== "reduced")
            throw new Error("expected a noise");
          expect(
            describePerception(undefined, {
              ...heard.perceived,
              type: heard.sourceEventType,
              modality: heard.modality,
              detailLevel: heard.detailLevel,
            }),
          ).toBe("You hear an indistinct noise.");
        }
      }
    };
    await observe(accept, "lift.raised", ["hall"]);
    await observe(north, "lift.carried", ["hall", "gallery"]);
    await observe(letGo, "lift.set-down", ["gallery"]);
  }
});
