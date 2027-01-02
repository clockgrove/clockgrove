// test-tier: 1
// test-seconds: 55.7
// test-claim: The words menu can refuse a repeated act without dispatch, disclosure or extra inference.
// test-reason: Exercises play_act, the actual closed menu and PostgreSQL clock and usage records.
import { expect, it, type TestContext } from "vitest";
import { adminSql } from "./admin-sql.js";
import { guestWorlds } from "./guest-shared-world.js";
import { act } from "./guest-word-case.js";
import { keeper, hammer as target } from "./living-play.js";

const chair = "beacon.chair";
const chest = "beacon.chest";
const out = "blow out the lantern";
const light = "light the lantern";
const suffix = "snuff the lamp then go north";
const sequence = "take the lantern then " + suffix;

async function room({ onTestFinished }: TestContext, mode?: "lift" | "hold") {
  const { call, fixture } = await (await guestWorlds(onTestFinished))("repeats", true, undefined, {
    time: mode ? "own" : "play",
    facts: [
      { subject: chair, fact: "mass", value: 5000 },
      { subject: chair, fact: "material", value: "oak" },
      { subject: chair, fact: "size", value: "armful" },
      ...(mode === "lift" ? [{ subject: target, fact: "people", value: 2 }] : []),
    ],
    policy: ({ entities }) => ({
      livingOnly: true,
      entities: entities.map((item) =>
        item.id === target
          ? { ...item, name: "Lantern", light: { flame: true, heat: true } }
          : item.id === keeper
            ? { ...item, manner: { heeds: ["light", "extinguish", "hold", "lift"] } }
            : item,
      ),
      fastenings: [
        { id: "catch", kind: "latch", on: { entityId: chest }, withstands: 60, fastened: false },
      ],
    }),
    refereeScript: {
      "Keeper, snuff the lamp": act("ask", {
        characterId: keeper,
        act: "extinguish",
        thingId: target,
      }),
      "withdraw my gift": [
        act("withdraw-gift", { personId: "*", objectId: target }),
        act("withdraw-gift", { personId: "*" }),
      ],
      "pick up the chair": act("pickup", { objectId: chair }),
      "bar the chest": act("bar", { objectId: chair, targetId: chest }),
      "lift with Keeper": act("lift", { objectId: target, personId: keeper }),
      "put down the lantern": { ...act("let-go"), absentAct: { kind: "drop", objectId: target } },
      "Keeper, hold this": act("ask-hold", { objectId: target, personId: keeper }),
      "take it back": { ...act("end-hold", { holdId: "*" }), absentAct: { kind: "let-go" } },
      "give the lantern": act("give", { objectId: target, to: "*" }),
      [out]: act("extinguish", { target }),
      [light]: act("light", { target }),
      "pick it up": act("pickup", { objectId: target }),
      "put it down": act("drop", { objectId: target }),
      "close the chest": act("fasten", { target: chest }),
      "open the chest": act("unfasten", { target: chest }),
      "put it inside": act("put", { objectId: target, containerId: chest }),
      "take it out": act("take-out", { objectId: target, containerId: chest }),
      [sequence]: { ...act("pickup", { objectId: target }), next: "5" },
      [suffix]: { ...act("extinguish", { target }), next: "5" },
      "go north": act("move", { exit: "north" }),
      "douse the lamp": { kind: "none", absentAct: { kind: "extinguish", target } },
    },
  });
  const { token } = (mode ? await call("play_start", { time: "own" }) : await call("play_join"))
    .value;
  const play = async (words: string) => {
    const result = await call("play_act", { words, token });
    expect(result.error, result.text).toBe(false);
    return result.value;
  };
  const sql = (query: string) => adminSql(fixture!.environment, query);
  const head = () =>
    sql(
      "SELECT simulation_time, (SELECT count(*) FROM clockgrove.events WHERE event_type IN ('visitor.sense','visitor.mobility','visitor.fasten','visitor.unfasten')) FROM clockgrove.partition_states",
    );
  const refused = async (words: string, reason: string) => {
    const before = await head();
    expect((await play(words)).outcome, words).toMatchObject({
      status: "refused",
      code: "no-effect",
      reason,
    });
    expect(await head()).toBe(before);
  };
  const committed = async (words: string, kind: string) => {
    expect((await play(words)).outcome, words).toMatchObject({
      status: "committed",
      ruling: { act: { kind } },
    });
  };
  return { play, sql, refused, committed, join: () => call("play_join") };
}

it("lantern repeats leave the clock and state alone", async (ctx) => {
  const { refused, committed } = await room(ctx);
  await refused(out, "It is not lit.");
  await refused("Keeper, snuff the lamp", "It is not lit.");
  await committed(light, "light");
  await refused(light, "It is already burning.");
  await committed(out, "extinguish");
});

it("pairs carrying, containment and fastening in both directions", async (ctx) => {
  const { refused, committed } = await room(ctx);
  await refused("put it down", "You are not carrying that.");
  await committed("pick it up", "pickup");
  await refused("pick it up", "You are already carrying that.");
  await refused("open the chest", "It is already open.");
  await refused("take it out", "It is not in there.");
  await committed("put it inside", "put");
  await refused("put it inside", "It is already in there.");
  await refused(out, "That is out of reach.");
  await refused(light, "That is out of reach.");
  await committed("close the chest", "fasten");
  await refused("close the chest", "It is already fastened.");
  await committed("open the chest", "unfasten");
});

it("pairs opening with the actual obstruction on a barred chest", async (ctx) => {
  const { refused, committed } = await room(ctx);
  await committed("pick up the chair", "pickup");
  await committed("bar the chest", "bar");
  await refused("open the chest", "It is barred by Chair. Move the bar first.");
});

it("pairs a shared lift with letting go without a competing drop", async (ctx) => {
  const { committed } = await room(ctx, "lift");
  await committed("lift with Keeper", "lift");
  await committed("put down the lantern", "let-go");
});

it("pairs an agreed hold with taking it back while carrying another thing", async (ctx) => {
  const { committed } = await room(ctx, "hold");
  await committed("pick it up", "pickup");
  await committed("Keeper, hold this", "ask-hold");
  await committed("pick up the chair", "pickup");
  await committed("take it back", "end-hold");
});

it("pairs gift offers with withdrawals for the same visitor", async (ctx) => {
  const { refused, committed, join } = await room(ctx);
  expect((await join()).error).toBe(false);
  await committed("pick it up", "pickup");
  await refused("withdraw my gift", "You have not offered them that gift.");
  await committed("give the lantern", "give");
  await refused("give the lantern", "You have already offered them that gift.");
  await committed("withdraw my gift", "withdraw-gift");
});

it("sequence stops on a paraphrase and a distant object gives away no state", async (ctx) => {
  const { play, committed } = await room(ctx);
  expect(await play(sequence)).toMatchObject({
    stoppedAt: 2,
    untried: "go north",
    results: [
      { outcome: { status: "committed", ruling: { act: { kind: "pickup", objectId: target } } } },
      { outcome: { status: "refused", code: "no-effect", reason: "It is not lit." } },
    ],
  });
  await committed("put it down", "drop");
  await committed("go north", "move");
  const { outcome } = await play("douse the lamp");
  expect(outcome).toMatchObject({ status: "refused", code: "no-effect" });
  expect(outcome.reason).not.toMatch(/lantern|lit|burning/i);
});

it("possible acts still commit in one reader call each", async (ctx) => {
  const { committed, sql } = await room(ctx);
  await committed(light, "light");
  await committed(out, "extinguish");
  expect(
    await sql(
      "SELECT count(*) FROM clockgrove.feature_model_calls WHERE evidence->>'feature'='visitor-words'",
    ),
  ).toBe("2");
});
