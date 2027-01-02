// test-tier: 1
// test-seconds: 16
// test-claim: Private receipts explain refusals and handling history includes only what each player saw.
// test-reason: Three living players act and ask through MCP over the same journal.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("recalls fastening, force, breakage, bars and light for the actor and witness", async ({
  onTestFinished,
}) => {
  const hammer = "beacon.hammer",
    chest = "beacon.chest",
    desk = "beacon.desk";
  const { call } = await (await guestWorlds(onTestFinished))("handling", true, undefined, {
    time: "play",
    policy: ({ entities }) => ({
      livingOnly: true,
      entities: entities.map((item) =>
        item.id === hammer
          ? { ...item, light: { flame: true, heat: true }, toolUses: ["pry"] }
          : item,
      ),
      fastenings: [
        { id: "catch", kind: "latch", on: { entityId: chest }, withstands: 60, fastened: false },
      ],
    }),
    facts: [
      { subject: "beacon.chair", fact: "mass", value: 5000 },
      { subject: "beacon.chair", fact: "material", value: "oak" },
      { subject: "beacon.chair", fact: "size", value: "armful" },
      { subject: desk, fact: "mass", value: 5000 },
      { subject: desk, fact: "material", value: "wood" },
      { subject: hammer, fact: "mass", value: 1000 },
      { subject: hammer, fact: "material", value: "iron" },
    ],
  });
  const actor = (await call("play_start")).value;
  const join = async () => (await call("play_join", { invitation: actor.invitation })).value.token;
  const witness = await join(),
    away = await join();
  async function play(action: object, token = actor.token) {
    let { value } = await call("play_act", { token, action });
    if (value.outcome?.confirm)
      value = (
        await call("play_act", { token, action: { ...action, confirm: value.outcome.confirm } })
      ).value;
    expect(value.outcome, JSON.stringify([action, value.outcome ?? value.error])).toMatchObject({
      status: "committed",
    });
    return value.outcome;
  }
  await play({ kind: "go", exit: "north" }, away);
  const token = actor.token;
  const failed = { token, action: { kind: "go", exit: "missing" }, key: "missing" };
  const { refusalId } = (await call("play_act", failed)).value;
  expect(refusalId).toEqual(expect.any(String));
  const refusal = {
    kind: "go",
    operands: { exit: "missing" },
    outcome: {
      status: "refused",
      code: "no-exit",
      reason: "There is no such exit here.",
      refusalId,
    },
  };
  expect((await call("play_why", { token })).value.refusal).toEqual(refusal);
  expect((await call("play_why", { token: witness, refusalId })).value).toMatchObject({
    refusal: null,
    unknown: true,
  });
  await play({ kind: "say", text: "Hello." }, witness);
  const look = (await call("play_look", { token })).value;
  expect((await call("play_why", { token })).value.events).toMatchObject([
    { eventId: look.items.at(-1).eventIds[0] },
  ]);
  await play({ kind: "carry", act: "pickup", thingId: hammer });
  expect((await call("play_act", failed)).value.refusalId).toBe(refusalId);
  expect((await call("play_recap", { token })).value.acts).toMatchObject([
    refusal,
    {
      kind: "carry",
      outcome: { status: "committed", performed: { kind: "pickup", target: hammer } },
    },
  ]);
  expect((await call("play_why", { token, refusalId })).value.refusal).toEqual(refusal);
  expect((await call("play_why", { token })).value.refusal).toBeUndefined();
  for (const kind of ["light", "extinguish"]) await play({ kind, target: hammer });
  await play({ kind: "fasten", target: chest });
  expect((await play({ kind: "force", target: chest })).fastening).toBe("held");
  expect((await play({ kind: "force", target: chest, toolId: hammer })).fastening).toBe("forced");
  await play({ kind: "bar", targetId: chest, objectId: "beacon.chair" });
  for (let i = 0; i < 2; i++) await play({ kind: "hit", toolId: hammer, targetId: desk });
  const history = async (token: string, thing: string) =>
    (await call("play_why", { token, thing })).value.entries.map(
      ({ text }: { text: string }) => text,
    );
  const name =
    "Guest " + actor.personaId.slice("persona-guest-".length, "persona-guest-".length + 6);
  for (const [thing, own, seen] of [
    [hammer, ["You lit Hammer.", "You put out Hammer."], ["lights Hammer.", "puts out Hammer."]],
    [
      chest,
      [
        "You fastened Chest.",
        "You tried to force open Chest.",
        "You forced open Chest.",
        "You barred Chest with Chair.",
      ],
      [
        "fastens Chest.",
        "tries to force open Chest.",
        "forces open Chest.",
        "bars Chest with Chair.",
      ],
    ],
    [desk, ["You broke Desk."], ["breaks Desk."]],
  ] as const) {
    expect(await history(actor.token, thing)).toEqual(expect.arrayContaining([...own]));
    expect(await history(witness, thing)).toEqual(
      expect.arrayContaining(seen.map((text) => name + " " + text)),
    );
    expect(await history(away, thing)).toEqual([
      expect.stringMatching(/^You come into Lighthouse hall\./u),
    ]);
  }
});
