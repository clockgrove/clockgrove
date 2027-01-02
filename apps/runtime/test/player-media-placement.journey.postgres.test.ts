// test-tier: 1
// test-seconds: 25
// test-claim: The latest known placement includes recall, lifting, resident help and departure.
// test-reason: Different players' histories require an actual multiplayer world and journal.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";
import type { Body } from "./lighthouse-world.js";

it("credits only perceived placements through recall, a lift, resident help and leaving", async ({
  onTestFinished,
}) => {
  const thing = "beacon.hammer",
    chest = "beacon.chest",
    keeper = "beacon.master";
  const { call } = await (await guestWorlds(onTestFinished))("placements", true, undefined, {
    time: "own",
    modelsOff: true,
    policy: ({ entities, mobility }) => ({
      carrying: true,
      entities: entities.map((e) =>
        e.id === keeper
          ? { ...e, manner: { heeds: ["hold"] } }
          : [thing, chest].includes(e.id)
            ? { ...e, media: { kind: "film", description: "A gull." } }
            : e,
      ),
      mobility: {
        ...mobility!,
        archetypes: mobility!.archetypes.map((k) =>
          k.id === "beacon.chest-kind" ? { ...k, mobility: "world" } : k,
        ),
      },
    }),
    facts: [
      { subject: chest, fact: "mass", value: 20000 },
      { subject: chest, fact: "people", value: 2 },
      { subject: chest, fact: "size", value: "two-person" },
    ],
  });
  const a = (await call("play_start", { name: "Ada", time: "own" })).value;
  const join = async (name: string) =>
    (await call("play_join", { invitation: a.invitation, name })).value;
  const b = await join("Bo"),
    c = await join("Cy");
  const run = async (player: Body, tool: string, args: Body = {}) => {
    const { value, error, text } = await call(tool, { token: player.token, ...args });
    expect(error, text).toBe(false);
    if (value.outcome)
      expect(value.outcome, value.outcome.reason).toMatchObject({ status: "committed" });
    return value;
  };
  const why = (p: Body, id = thing) => run(p, "play_why", { thing: id });
  const pickup = (p: Body) => run(p, "carry", { thingId: thing, act: "pickup" });
  const go = (p: Body, exit: string) => run(p, "go", { exit });
  await go(c, "north");
  await run(a, "action", { kind: "lift", objectId: chest, personId: b.personaId });
  await run(b, "action", {
    kind: "accept",
    personId: a.personaId,
    objectId: chest,
    help: "lift",
  });
  await run(b, "action", { kind: "let-go" });
  expect((await why(a, chest)).by?.id).toBe(b.personaId);
  await pickup(b);
  await go(b, "north");
  await run(a, "carry", { act: "recall", thingId: thing });
  expect(await why(a)).toMatchObject({
    by: { id: a.personaId },
    text: expect.stringContaining("called Hammer back"),
  });
  await go(c, "south");
  expect((await why(c, chest)).by).toBeNull();
  expect((await why(c)).by).toBeNull();
  await pickup(a);
  await run(a, "action", { kind: "hold-for", personId: keeper, objectId: thing });
  await run(a, "action", { kind: "lift", objectId: chest, personId: c.personaId });
  await run(c, "action", { kind: "accept", personId: a.personaId, objectId: chest, help: "lift" });
  expect((await run(a, "action", { kind: "let-go" })).outcome.text).toBe(
    "You got Hammer back. You set down Chest together.",
  );
  await run(a, "action", { kind: "hold-for", personId: keeper, objectId: thing });
  await go(a, "north");
  expect((await run(a, "action", { kind: "let-go" })).outcome.text).toBe("Hammer was set down.");
  await go(a, "south");
  expect(await why(a)).toMatchObject({
    by: { id: a.personaId },
    text: expect.stringContaining("put Hammer down"),
  });
  await pickup(a);
  const held = await run(a, "play_act", {
    action: { kind: "ask-hold", personId: keeper, objectId: thing },
  });
  await go(a, "north");
  await run(a, "play_act", { action: { kind: "end-hold", holdId: held.look.holdsFor[0].holdId } });
  await go(a, "south");
  expect((await why(a)).by?.id).toBe(keeper);
  await pickup(c);
  await run(c, "play_leave");
  expect((await why(a)).by?.id).toBe(c.personaId);
  expect((await why(await join("Di"))).by).toBeNull();
});
