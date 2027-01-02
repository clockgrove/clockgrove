// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 8
// test-claim: Town players answer help from looks, see local exchanges and causes, and see committed hands until release.
import { expect, it } from "vitest";
import { guestWorlds, journalOf, type World } from "./guest-shared-world.js";

const chest = "beacon.chest";
const lift = { kind: "lift", objectId: chest };
const steady = { kind: "steady", exit: "rope" };
const release = { kind: "let-go" };

async function player(world: World, name: string) {
  const { token, personaId } = (await world.call("play_join", { name })).value;
  return {
    id: personaId,
    play: async (action: object) => (await world.call("play_act", { token, action })).value,
    look: async () => (await world.call("scene", { token })).value,
    act: async (action: object) => (await world.call("action", { token, ...action })).value,
    go: async (exit: string) => (await world.call("go", { token, exit })).value,
    leave: async () => world.call("play_leave", { token }),
  };
}

it("shows both sides, visible requests and answers, and ends help on release, movement and departure", async ({
  onTestFinished,
}) => {
  const world = await (await guestWorlds(onTestFinished))("help", true, undefined, {
    policy: (policy) => ({
      carrying: true,
      spaces: policy.spaces.map((room) =>
        room.id === "beacon.hall"
          ? {
              ...room,
              exits: [...room.exits, { name: "rope", to: "beacon.gallery", way: { steady: true } }],
            }
          : room,
      ),
      mobility: {
        ...policy.mobility!,
        archetypes: policy.mobility!.archetypes.map((kind) =>
          kind.id === "beacon.chest-kind" ? { ...kind, mobility: "world" } : kind,
        ),
      },
    }),
    facts: [
      { subject: chest, fact: "mass", value: 20000 },
      { subject: chest, fact: "people", value: 2 },
      { subject: chest, fact: "size", value: "two-person" },
    ],
  });
  const ada = await player(world, "Ada"),
    bo = await player(world, "Bo"),
    cy = await player(world, "Cy"),
    di = await player(world, "Di");
  await di.go("north");
  await cy.look();
  await ada.act({ ...steady, personId: bo.id });
  const reply = { help: "steady", personId: ada.id, exit: "rope" };
  const invitation = await bo.look();
  expect(invitation.wayHelp[0].actions).toEqual([
    { kind: "accept", ...reply },
    { kind: "decline", ...reply },
  ]);
  expect((await cy.look()).perceived).toContain("Ada asks Bo to steady rope.");
  await bo.act(invitation.wayHelp[0].actions[0]);
  expect((await cy.look()).perceived).toEqual(["Bo agrees to steady rope for Ada."]);
  expect((await di.look()).perceived ?? []).toEqual([]);
  await bo.act(release);
  expect((await ada.look()).perceived).toContain("Bo lets go. The help to steady rope has ended.");

  const ask = { ...lift, personId: bo.id };
  const first = await ada.act(ask);
  expect(first.look.lifts[0]).toMatchObject({
    asked: [{ id: bo.id, name: "Bo" }],
    actions: [release],
  });
  const answer = { personId: ada.id, help: "lift", objectId: chest };
  expect((await bo.look()).lifts[0]).toMatchObject({
    askedBy: { id: ada.id, name: "Ada" },
    actions: [
      { kind: "accept", ...answer },
      { kind: "decline", ...answer },
    ],
  });
  await ada.act({ ...steady, personId: cy.id });
  const released = await ada.act(release);
  expect((await bo.look()).perceived).toContain("Ada withdraws the request to lift Chest.");
  expect((await cy.look()).perceived).toContain("Ada withdraws the request to steady rope.");
  expect(released.outcome.text).toBe(
    "You withdrew from lifting Chest. You withdrew your request for help at rope.",
  );
  expect(released.look.lifts).toBeUndefined();
  expect(released.look.wayHelp).toBeUndefined();

  await ada.act(ask);
  await bo.go("north");
  const absent = await ada.act(ask);
  expect(absent.outcome).toMatchObject({
    status: "refused",
    code: "not-present",
    reason: "That person is not here. Bo left Lighthouse hall.",
  });
  const ended = await ada.look();
  expect(ended.lifts).toBeUndefined();
  expect(ended.perceived).toContain("Bo leaves. The request to lift Chest has ended.");
  await bo.go("south");
  await ada.act(ask);
  await cy.look();
  await bo.act((await bo.look()).lifts[0].actions[0]);
  const denied = await cy.act({ ...steady, personId: bo.id });
  expect(denied.outcome).toMatchObject({
    status: "refused",
    code: "cannot-help",
    reason: "The helper is already carrying something with others. Ada and Bo lift Chest together.",
  });
  expect((await ada.look()).lifts[0]).toMatchObject({ state: "carrying", actions: [release] });
  await bo.leave();
  const down = await ada.look();
  expect(down.lifts).toBeUndefined();
  expect(down.perceived).toContain("Bo leaves, and Chest is set down.");
  await ada.act({ ...lift, personId: cy.id });
  expect((await cy.play({ kind: "decline", personId: ada.id })).outcome.status).toBe("committed");
  expect((await ada.look()).lifts).toBeUndefined();
  await ada.act({ ...steady, personId: cy.id });
  await di.go("south");
  await di.act({ ...lift, personId: cy.id });
  expect((await cy.play({ kind: "accept" })).outcome).toMatchObject({
    status: "refused",
    code: "request-unclear",
  });
  const agreed = await cy.play({ kind: "accept", personId: ada.id });
  expect(agreed.outcome.status).toBe("committed");
  expect(agreed.look.wayHelp[0]).toMatchObject({ exit: "rope", actions: [release] });
  await journalOf(world).replays();
});

it("counts hands on ways in the helper’s look when an armful is refused", async ({
  onTestFinished,
}) => {
  const hammer = "beacon.hammer";
  const world = await (await guestWorlds(onTestFinished))("hands", true, undefined, {
    policy: (policy) => ({
      carrying: true,
      spaces: policy.spaces.map((room) =>
        room.id === "beacon.hall"
          ? {
              ...room,
              exits: [...room.exits, { name: "rope", to: "beacon.gallery", way: { steady: true } }],
            }
          : room,
      ),
    }),
    facts: [{ subject: hammer, fact: "size", value: "armful" }],
  });
  const ada = await player(world, "Ada");
  const bo = await player(world, "Bo");
  const pickup = { kind: "carry", act: "pickup", thingId: hammer };
  for (const kind of ["steady", "hold-open"]) {
    await ada.act({ kind, exit: "rope", personId: bo.id });
    const invitation = await bo.look();
    expect(invitation.load).toBeUndefined();
    await bo.act(invitation.wayHelp[0].actions[0]);
    const load = { band: "easy", words: "You have one hand on a way." };
    expect((await bo.look()).load).toEqual(load);
    expect((await ada.look()).load).toBeUndefined();
    expect(await bo.play(pickup)).toMatchObject({
      outcome: {
        status: "refused",
        code: "too-much",
        reason: expect.stringContaining("needs more hands"),
      },
      look: { load, loadGrams: 0 },
    });
    expect((await bo.act(release)).look.load).toBeUndefined();
  }
  expect((await bo.play(pickup)).outcome.status).toBe("committed");
});

it("answers a remembered way in darkness without teaching its name to the helper", async ({
  onTestFinished,
}) => {
  const world = await (await guestWorlds(onTestFinished))("dark-way", true, undefined, {
    policy: (policy) => ({
      spaces: policy.spaces.map((room) =>
        room.id === "beacon.hall"
          ? {
              ...room,
              dark: true,
              exits: [
                ...room.exits.map((exit) => ({ ...exit, lit: true })),
                { name: "rope", to: "beacon.gallery", reverse: "south", way: { steady: true } },
              ],
            }
          : room,
      ),
    }),
  });
  const ada = await player(world, "Ada"),
    bo = await player(world, "Bo"),
    cy = await player(world, "Cy");
  await ada.go("north");
  await ada.go("south");
  await cy.look();
  expect((await ada.act({ ...steady, personId: bo.id })).outcome.status).toBe("committed");
  const look = await bo.look();
  expect(JSON.stringify(look.wayHelp)).not.toContain("rope");
  expect(look.wayHelp[0].exit).toMatch(/^pending-way-\d+$/u);
  expect((await bo.act(look.wayHelp[0].actions[1])).outcome.text).toBe(
    "You declined to help at a way.",
  );
  await ada.act({ ...steady, personId: bo.id });
  const accepted = await bo.act((await bo.look()).wayHelp[0].actions[0]);
  expect(accepted.outcome).toMatchObject({
    status: "committed",
    text: "You agreed to help at a way.",
  });
  expect(accepted.look.wayHelp[0]).toMatchObject({
    state: "helping",
    exit: "a way",
    actions: [release],
  });
  expect((await cy.look()).perceived ?? []).toEqual([]);
});

it("greets a visible resident without a topic", async ({ onTestFinished }) => {
  const world = await (await guestWorlds(onTestFinished))("greet", true, undefined, {
    tellDeeds: true,
    policy: ({ spaces }) => ({
      carrying: true,
      spaces: spaces.map((room) => (room.id === "beacon.gallery" ? { ...room, dark: true } : room)),
    }),
  });
  const ada = await player(world, "Ada");
  const bo = await player(world, "Bo");
  const greeting = await ada.play({ kind: "talk", personId: "beacon.master" });
  expect(greeting.outcome).toMatchObject({ status: "committed", talkId: expect.any(String) });
  expect((await bo.look()).speech).toContainEqual(expect.objectContaining({ text: "Hello." }));

  const hammer = "beacon.hammer";
  const carry = (act: string) =>
    ada.play({ kind: "carry", act, thingId: hammer, ...(act === "give" && { toId: bo.id }) });
  expect((await carry("pickup")).outcome.status).toBe("committed");
  await ada.play({ kind: "ask-hold", objectId: hammer, personId: bo.id });
  expect((await bo.play({ kind: "decline" })).outcome.status).toBe("committed");
  expect((await carry("give")).outcome.status).toBe("committed");
  expect((await bo.play({ kind: "accept", personId: ada.id })).look.inventory).toContain(hammer);
  await ada.go("north");
  await bo.go("north");
  await bo.play({ kind: "ask-hold", objectId: hammer, personId: ada.id });
  const { holdId } = (await ada.look()).holdsFor[0];
  expect((await ada.play({ kind: "decline-hold", holdId })).outcome).toMatchObject({
    status: "committed",
    text: "You declined to hold something.",
  });
});
