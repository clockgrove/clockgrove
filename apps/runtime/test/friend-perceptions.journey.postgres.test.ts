// test-tier: 1
// test-seconds: 20
// test-claim: Friends see handling and whispers, hear laden steps in darkness and replay only their own surviving perceptions.
// test-reason: Guest checkpoints, the notebook and undo share a served world's PostgreSQL journal.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("keeps each friend's view of the hall through darkness and undo", { timeout: 60_000 }, async ({
  onTestFinished,
}) => {
  const hammer = "beacon.hammer";
  const { call } = await (await guestWorlds(onTestFinished))("friends", true, undefined, {
    time: "play",
    policy: ({ spaces, entities }) => ({
      notebook: true,
      carrying: true,
      spaces: spaces.map((room) =>
        room.id === "beacon.hall"
          ? { ...room, dark: true, exits: room.exits.map((exit) => ({ ...exit, lit: true })) }
          : room.id === "beacon.gallery"
            ? { ...room, lights: ["beacon.hall"] }
            : room,
      ),
      entities: entities.map((item) =>
        item.id === hammer ? { ...item, light: { flame: true, heat: true } } : item,
      ),
    }),
    facts: [
      { subject: "beacon.hall", fact: "sky", value: "covered" },
      { subject: hammer, fact: "mass", value: 15_000 },
    ],
  });
  const a = (await call("start_world", { entry: "invited" })).value;
  const join = async () => (await call("enter_world", { invitation: a.invitation })).value;
  const b = await join();
  type Player = { token: string; personaId: string };
  const name = (p: Player) =>
    "Guest " + p.personaId.slice("persona-guest-".length, "persona-guest-".length + 6);
  const run = async (p: Player, tool: string, args = {}) =>
    (await call(tool, { token: p.token, ...args })).value;
  const doAct = async (p: Player, tool: string, args = {}) => {
    const answer = await run(p, tool, args);
    expect(answer.outcome, tool).toMatchObject({ status: "committed" });
  };
  // A can address B by voice. C arrives too late to have heard it.
  await doAct(b, "shared_say", { text: "Here." });
  const c = await join();
  const look = () => run(c, "shared_look");
  const notebook = async () =>
    (await run(c, "shared_notebook")).entries.map(({ text }: { text: string }) => text);
  const carry = (p: Player, act: string, toId?: string) =>
    doAct(p, "shared_carry", { act, thingId: hammer, ...(toId && { toId }) });
  const flame = (kind: string) => doAct(a, "play_act", { action: { kind, target: hammer } });
  const whisper = (text: string) => doAct(a, "shared_whisper", { personId: b.personaId, text });
  const dark = await look();
  expect(dark.people).toEqual([]);
  await whisper("In darkness");
  expect((await run(b, "shared_look")).speech).toMatchObject([
    { text: "In darkness", private: true },
  ]);
  await carry(a, "pickup");
  expect((await look()).perceived).toEqual([]);
  const unseen = await run(c, "shared_carry", { act: "pickup", thingId: hammer });
  expect(unseen.outcome.status).toBe("refused");
  expect(unseen.outcome.reason).not.toContain(name(a));
  await flame("light");
  await whisper("Just us");
  await carry(a, "drop");
  const first = await look();
  expect(first.perceived).toEqual([
    `${name(a)} lights Hammer. Light reaches you now.`,
    `${name(a)} whispers to ${name(b)}.`,
    `${name(a)} drops Hammer.`,
  ]);
  expect(JSON.stringify(first)).not.toContain("Just us");
  await carry(a, "pickup");
  const taken = `${name(a)} takes Hammer.`;
  const refused = await run(c, "shared_carry", { act: "pickup", thingId: hammer });
  expect(refused.outcome).toMatchObject({
    status: "refused",
    reason: expect.stringContaining(taken),
  });
  expect((await look()).perceived).toEqual([taken]);
  await carry(a, "give", b.personaId);
  await doAct(b, "shared_carry", {
    act: "accept",
    thingId: (await run(b, "shared_look")).gifts[0].id,
  });
  const history = (await run(b, "play_why", { thing: hammer })).entries;
  expect(history).toContainEqual(
    expect.objectContaining({ text: `${name(a)} offers Hammer to ${name(b)}.` }),
  );
  expect(history).toContainEqual(expect.objectContaining({ text: "You accepted Hammer." }));
  expect(history).not.toContainEqual(expect.objectContaining({ text: "You gave away Hammer." }));
  await carry(b, "give", a.personaId);
  await doAct(a, "shared_carry", {
    act: "accept",
    thingId: (await run(a, "shared_look")).gifts[0].id,
  });
  await doAct(a, "play_act", {
    action: { kind: "put", objectId: hammer, containerId: "beacon.chest" },
  });
  // An open chest lets the lamp shine on.
  const put = `${name(a)} puts Hammer in Chest.`;
  expect((await look()).perceived).toEqual([
    `${name(a)} offers Hammer to ${name(b)}.`,
    `${name(b)} accepts Hammer from ${name(a)}. ${name(a)} gives Hammer to ${name(b)}.`,
    `${name(b)} offers Hammer to ${name(a)}.`,
    `${name(a)} accepts Hammer from ${name(b)}. ${name(b)} gives Hammer to ${name(a)}.`,
    put,
  ]);
  const again = await look();
  expect(again.people).toContainEqual(expect.objectContaining({ id: b.personaId, name: name(b) }));
  const before = await notebook();
  expect(before).toContain(put);
  expect(before).toContain(taken);
  expect(before.join(" ")).not.toMatch(/Just us|In darkness/u);
  expect(await notebook()).toEqual(before);
  await doAct(a, "shared_commons", { kind: "undo" });
  expect(await notebook()).not.toContain(put);
  await flame("extinguish");
  await doAct(a, "shared_go", { exit: "north" });
  expect((await look()).perceived).toEqual([
    `${name(a)} puts out Hammer. It is dark here now.`,
    "You hear heavy footsteps.",
  ]);
  await flame("light");
  expect((await look()).perceived).toEqual(["Light reaches you now."]);
  await flame("extinguish");
  expect((await look()).perceived).toEqual(["It is dark here now."]);
});
