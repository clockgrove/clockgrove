// test-tier: 1
// test-seconds: 16
// test-claim: Plain play lists perceived holds and operates them, damage and repair without a model.
// test-reason: MCP menus and command receipts must agree across persisted changes of the same world.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

const hammer = "beacon.hammer";
const desk = "beacon.desk";
const chest = "beacon.chest";
const policy = {
  livingOnly: true,
  fastenings: [
    {
      id: "beacon.blue-door",
      kind: "lock",
      on: { spaceId: "beacon.hall", exit: "north" },
      keyId: hammer,
      withstands: 60,
    },
  ],
};

it("lists and performs plain fastening and damage acts without a model", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const { call } = await start("plain", true, undefined, {
    time: "play",
    policy,
    facts: [
      { subject: "beacon.axe-01", fact: "mass", value: 500 },
      { subject: "beacon.axe-01", fact: "material", value: "wood" },
      { subject: "beacon.chair", fact: "mass", value: 5000 },
      { subject: "beacon.chair", fact: "material", value: "oak" },
      { subject: "beacon.chair", fact: "size", value: "armful" },
      { subject: desk, fact: "mass", value: 5000 },
      { subject: desk, fact: "material", value: "wood" },
      { subject: hammer, fact: "mass", value: 1000 },
      { subject: hammer, fact: "material", value: "iron" },
      { subject: "visitor", fact: "mends", value: ["wood"] },
    ],
  });
  const { token } = (await call("play_start")).value;
  const play = async (action: object) => {
    const { value } = await call("play_act", { token, action });
    expect(value.outcome, JSON.stringify([action, value.outcome ?? value.error])).toMatchObject({
      status: "committed",
    });
    return value;
  };
  const held = await play({ kind: "carry", act: "pickup", thingId: hammer });
  const unlock = { kind: "unfasten", target: "north" };
  const lockDoor = { kind: "fasten", target: "north" };
  const force = { kind: "force", target: "north" };
  expect(held.may.act).toEqual(
    expect.arrayContaining([unlock, force, { kind: "hit" }, { kind: "bar" }, { kind: "brace" }]),
  );
  expect(held.may.act).not.toContainEqual(lockDoor);
  const { invitation } = (await call("play_invite", { token, kind: "watch" })).value;
  const watcher = (await call("play_join", { invitation })).value;
  expect(watcher.as).toBe("watch");
  const watching = (await call("play_look", { token: watcher.token })).value;
  expect(watching.may.act).not.toContainEqual(unlock);
  expect(watching.may.act).not.toContainEqual(force);
  const opened = await play(unlock);
  expect(opened.outcome.fastening).toBe("open");
  expect(opened.may.act).toContainEqual(lockDoor);
  expect(opened.may.act).not.toContainEqual(force);
  expect((await play(lockDoor)).outcome.fastening).toBe("fastened");
  expect((await play(force)).outcome.fastening).toBe("held");
  const tools = { toolId: hammer, targetId: desk };
  const hit = await play({ kind: "hit", ...tools });
  expect(hit.may.act).toContainEqual({ kind: "mend" });
  const repaired = await play({ kind: "mend", ...tools, materialId: "beacon.axe-01" });
  expect(repaired.may.act).not.toContainEqual({ kind: "mend" });
  const barred = await play({ kind: "bar", objectId: "beacon.chair", targetId: chest });
  expect(barred.outcome.fastening).toBe("barred");
  expect(barred.may.act).not.toContainEqual({ kind: "bar" });
  const braced = await play({ kind: "brace", objectId: hammer, exit: "north" });
  expect(braced.may.act).not.toContainEqual({ kind: "brace" });
});

it("keeps a lock out of a hearing-only player's menu", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call } = await start("unseen", true, undefined, {
    time: "play",
    policy,
    facts: [{ subject: "visitor", fact: "senses", value: ["hearing"] }],
  });
  const { token } = (await call("play_start")).value;
  const { value } = await call("play_look", { token });
  expect(value.may.act).toContainEqual({ kind: "say" });
  for (const kind of ["fasten", "unfasten", "force"])
    expect(value.may.act).not.toContainEqual(expect.objectContaining({ kind }));
  const { value: tried } = await call("play_act", { token, action: { kind: "go", exit: "north" } });
  expect(tried.outcome).toMatchObject({ status: "refused", reason: "That way is held shut." });
});

it("offers the same tries on dark ways and gives nothing away for guessed ones", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const { call } = await start("dark", true, undefined, {
    time: "play",
    policy: ({ spaces }) => ({
      ...policy,
      spaces: spaces.map((room) =>
        room.id === "beacon.hall"
          ? {
              ...room,
              dark: true,
              exits: room.exits
                .map((exit) => ({ ...exit, lit: true }))
                .concat([{ name: "steps", to: "beacon.tower", lit: false }]),
            }
          : room,
      ),
    }),
  });
  const { token } = (await call("play_start")).value;
  const { value } = await call("play_look", { token });
  for (const target of ["north", "east"])
    for (const kind of ["fasten", "unfasten", "force"])
      expect(value.may.act).toContainEqual({ kind, target });
  expect(value.may.act).not.toContainEqual(expect.objectContaining({ target: "steps" }));
  for (const target of ["steps", "invented"]) {
    const { value: tried } = await call("play_act", { token, action: { kind: "force", target } });
    expect(tried.outcome).toMatchObject({
      status: "refused",
      reason: "It is too dark to find that way.",
    });
  }
});
