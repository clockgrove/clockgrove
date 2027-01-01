// test-tier: 1
// test-seconds: 22
// test-claim: Witnesses name the actor and thing for shoves, breakage and fire. The player recalls their own and requested acts.
// test-reason: Guest play and notebook reads replay the same PostgreSQL journal.
import { expect, it } from "vitest";
import { decodeVisitorCommandResult, visitorRequest } from "../../../packages/client/src/index.js";
import { guestScope, guestWorlds, poster, visitor } from "./guest-shared-world.js";

it("names who acted in sight and in thing history", async ({ onTestFinished }) => {
  const hammer = "beacon.hammer",
    jug = "beacon.axe-01",
    chair = "beacon.chair",
    desk = "beacon.desk",
    keeper = "beacon.master",
    glass = "beacon.glass";
  const words = "Smash the glass with my hammer.";
  const { call, world } = await (await guestWorlds(onTestFinished))(
    "attribution",
    true,
    undefined,
    {
      steadyWeather: true,
      tellDeeds: true,
      refereeScript: {
        [words]: { kind: "act", act: { kind: "destroy", toolId: hammer, targetId: glass } },
      },
      policy: ({ entities }) => ({
        livingOnly: true,
        notebook: true,
        fire: true,
        actLengths: { move: 0, pickup: 0, drop: 0, pour: 0, light: 0, hold: 0 },
        entities: entities.map((item) =>
          item.id === hammer
            ? { ...item, light: { flame: true, heat: true } }
            : item.id === keeper
              ? { ...item, manner: { heeds: ["take", "drop", "light", "extinguish"] } }
              : item,
        ),
      }),
      elementClasses: [{ material: "wood", class: "wood", status: "confirmed" }],
      facts: [
        { subject: jug, fact: "amount", value: 1 },
        { subject: jug, fact: "capacity", value: 1 },
        { subject: jug, fact: "holds", value: "water" },
        { subject: jug, fact: "mass", value: 300 },
        { subject: jug, fact: "material", value: "glass" },
        { subject: desk, fact: "mass", value: 5000 },
        { subject: desk, fact: "material", value: "wood" },
        { subject: hammer, fact: "mass", value: 1000 },
        { subject: hammer, fact: "material", value: "iron" },
      ],
    },
  );
  const join = async () => (await call("play_join")).value;
  const actor = await join(),
    witness = await join(),
    away = await join(),
    who = visitor(actor.personaId).name;
  const play = async (action: object, token = actor.token) => {
    let { value } = await call("play_act", { token, action });
    if (value.outcome?.confirm)
      value = (
        await call("play_act", { token, action: { ...action, confirm: value.outcome.confirm } })
      ).value;
    expect(value.outcome, JSON.stringify([action, value.outcome ?? value.error])).toMatchObject({
      status: "committed",
    });
  };
  await play({ kind: "go", exit: "north" }, away.token);
  const request = { kind: "ask", characterId: keeper, thingId: chair };
  await play({ ...request, act: "take" });
  const blocked = await call("play_act", {
    token: actor.token,
    action: { kind: "carry", act: "pickup", thingId: chair },
  });
  expect(blocked.value.outcome).toMatchObject({
    status: "refused",
    reason: expect.stringContaining("Keeper takes Chair."),
  });
  await play({ ...request, act: "drop" });
  await play({ kind: "ask", characterId: keeper, act: "light", thingId: hammer });
  await play({ kind: "shove", characterId: keeper });
  await play({ kind: "shove", objectId: chair });
  for (const thingId of [hammer, jug]) await play({ kind: "carry", act: "pickup", thingId });
  await play({ kind: "hold", objectId: hammer, targetId: desk });
  await play({ kind: "pour", objectId: jug, into: desk });
  await play({ kind: "carry", act: "drop", thingId: jug });
  const post = poster(world.origin);
  const scope = await guestScope(world.origin, actor.token);
  const smash = async (confirmCommandId?: string) => {
    const context = await post(
      "/v1/runtime/visitors/state",
      { remember: false, version: 1, ...scope },
      actor.token,
    );
    const { body, commandId } = visitorRequest(
      scope as never,
      ((await context.json()) as { command: unknown }).command,
      {
        kind: "referee",
        action: words,
        ...(confirmCommandId && { confirmCommandId }),
      },
    );
    const response = await post("/v1/runtime/commands", body, actor.token);
    return { commandId, result: decodeVisitorCommandResult(await response.json(), commandId) };
  };
  const warning = await smash();
  expect(warning.result).toMatchObject({
    status: "refused",
    refusal: { code: "confirmation-required" },
  });
  expect((await smash(warning.commandId)).result).toMatchObject({ status: "committed" });
  const look = async (token: string) => (await call("play_look", { token })).value.perceived;
  const seen = await look(witness.token);
  const acts = [
    "Keeper takes Chair.",
    "Keeper drops Chair.",
    "Keeper lights Hammer.",
    who + " shoves Keeper.",
    who + " shoves Chair.",
    who + " lights Desk.",
    who + " puts out Desk.",
    who + " drops Axe. It breaks.",
    who + " breaks Glass.",
  ];
  expect(seen).toEqual(expect.arrayContaining(acts));
  expect(seen).toContain("You hear a sound.");
  const absent = await look(away.token);
  for (const line of acts) expect(absent).not.toContain(line);
  for (const [thing, lines] of [
    [keeper, ["You shoved Keeper."]],
    [hammer, ["Keeper lights Hammer."]],
    [chair, ["Keeper takes Chair.", "Keeper drops Chair.", "You shoved Chair."]],
    [desk, ["You lit Desk.", "You put out Desk."]],
    [jug, ["You dropped and broke Axe."]],
    [glass, ["You broke Glass."]],
  ] as const) {
    const history = (await call("play_why", { token: actor.token, thing })).value;
    const texts = history.entries.map((entry: { text: string }) => entry.text);
    expect(texts, thing).toEqual(expect.arrayContaining([...lines]));
    if (thing === hammer) expect(texts).not.toContain("You lit Hammer.");
  }
});
