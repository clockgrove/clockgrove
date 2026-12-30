// test-tier: 1
// test-seconds: 46
// test-claim: Contact answers and later burnout reach the actor and local witnesses through their own senses.
// test-reason: Guests read different positions and action receipts over the same PostgreSQL journal.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("reports lighting, softening, catching, spilling, quenching, filling and burnout only where perceived", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const hammer = "beacon.hammer",
    jug = "beacon.axe-01",
    wax = "beacon.chair",
    paper = "beacon.desk",
    cup = "beacon.chest";
  const { call } = await start("answers", true, undefined, {
    time: "play",
    steadyWeather: true,
    decisionAndTideIntervalMs: 60_000n,
    policy: ({ entities }) => ({
      fire: true,
      actLengths: { pickup: 0, light: 0, hold: 0, pour: 60_000, move: 0 },
      entities: entities.map((item) =>
        item.id === hammer
          ? { ...item, light: { flame: true, heat: true } }
          : item.id === jug
            ? { ...item, name: "Jug" }
            : item,
      ),
    }),
    elementClasses: [
      { material: "beeswax", class: "wax", status: "confirmed" },
      { material: "paper", class: "tinder", status: "confirmed" },
    ],
    facts: [
      { subject: wax, fact: "material", value: "beeswax" },
      { subject: paper, fact: "material", value: "paper" },
      { subject: cup, fact: "capacity", value: 1 },
      ...[jug, hammer].flatMap((subject) => [
        { subject, fact: "holds", value: "water" },
        { subject, fact: "capacity", value: 2 },
        { subject, fact: "amount", value: 2 },
      ]),
    ].sort((a, b) => a.subject.localeCompare(b.subject) || a.fact.localeCompare(b.fact)),
  });
  const join = async () => (await call("shared_join")).value;
  const actor = await join(),
    witness = await join(),
    away = await join();
  const play = async (action: object, token = actor.token) => {
    const { value } = await call("play_act", { token, action });
    expect(value.outcome, JSON.stringify([action, value.outcome ?? value.error])).toMatchObject({
      status: "committed",
    });
    return value;
  };
  const seen = async (token: string) => (await call("play_look", { token })).value.perceived;
  await play({ kind: "go", exit: "north" }, away.token);
  for (const thingId of [hammer, jug]) await play({ kind: "carry", act: "pickup", thingId });
  const answer = async (action: object) => (await play(action)).outcome.elementOutcomes;
  expect(await answer({ kind: "light", target: hammer })).toEqual(["Hammer is now lit."]);
  const heat = (targetId: string) => ({ kind: "hold", objectId: hammer, targetId });
  expect(await answer(heat(wax))).toEqual(["Chair softened in the heat."]);
  const ignite = async (token = actor.token) => {
    const action = heat(paper);
    const { outcome } = (await call("play_act", { token, action })).value;
    expect(outcome).toMatchObject({ status: "refused", code: "confirmation-required" });
    return play({ ...action, confirm: outcome.confirm }, token);
  };
  expect((await ignite()).outcome.elementOutcomes).toEqual(["Desk caught fire."]);
  expect(await answer({ kind: "pour", objectId: jug, into: paper })).toEqual([
    "2 measures of water spilled onto Desk.",
    "Desk went out.",
  ]);
  expect(await answer({ kind: "pour", objectId: hammer, into: cup })).toEqual([
    "Chest received 1 measure of water and is now full.",
    "1 measure of water spilled from Hammer onto the ground.",
  ]);
  const who = "Guest " + actor.personaId.slice(14, 20);
  expect(await seen(witness.token)).toEqual(
    expect.arrayContaining([
      `${who} lights Hammer.`,
      "Chair softened in the heat.",
      `${who} lights Desk.`,
      "2 measures of water spilled onto Desk.",
      `${who} puts out Desk.`,
      "Chest received 1 measure of water and is now full.",
      "1 measure of water spilled from Hammer onto the ground.",
    ]),
  );
  expect((await seen(away.token)).join(" ")).not.toMatch(/Hammer|Desk|Chair|Chest|spilled/);
  const listening = await start("listening", true, undefined, {
    time: "play",
    steadyWeather: true,
    facts: [
      { subject: jug, fact: "amount", value: 2 },
      { subject: jug, fact: "capacity", value: 2 },
      { subject: jug, fact: "holds", value: "water" },
      { subject: "visitor", fact: "senses", value: ["hearing"] },
    ],
  });
  const listener = (await listening.call("shared_join")).value.token;
  const pourer = (await listening.call("shared_join")).value.token;
  const listenAct = async (action: object) =>
    (await listening.call("play_act", { token: pourer, action })).value.outcome;
  await listenAct({ kind: "carry", act: "pickup", thingId: jug });
  expect((await listenAct({ kind: "pour", objectId: jug })).elementOutcomes).toEqual([
    "You hear a splash.",
  ]);
  expect((await listening.call("play_look", { token: listener })).value.perceived).toEqual([
    "You hear a splash.",
  ]);
  const solo = (await call("start_world", { entry: "one", time: "play" })).value.token;
  await play({ kind: "carry", act: "pickup", thingId: hammer }, solo);
  await play({ kind: "light", target: hammer }, solo);
  await ignite(solo);
  // The pour crosses an exposure. Its answer carries both the immediate
  // spill and what the player saw burn during the time the action took.
  const elapsed = await play({ kind: "pour", objectId: hammer }, solo);
  expect(elapsed.outcome.elementOutcomes).toEqual([
    "2 measures of water spilled from Hammer onto the ground.",
  ]);
  expect(elapsed.perceived).toContain("Desk burned to ash.");
});
