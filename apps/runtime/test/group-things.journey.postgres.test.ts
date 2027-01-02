// test-tier: 1
// test-seconds: 25
// test-claim: Friends see an open find, learn a gift and recall held, bagged and abandoned things in view of others, with undo.
// test-reason: The admitted recipient, views and undo depend on the served PostgreSQL world.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("shares a find, returns it from a friend or a distant floor and rewinds both", async ({
  onTestFinished,
}) => {
  const axe = "beacon.axe-01";
  const { call } = await (await guestWorlds(onTestFinished))("friends", true, undefined, {
    time: "play",
    policy: ({ entities, spaces }) => ({
      spaces: spaces.map((s) =>
        s.id === "beacon.hall"
          ? { ...s, dark: true, exits: s.exits.map((exit) => ({ ...exit, lit: true })) }
          : s,
      ),
      entities: entities.map((t) =>
        t.id === axe ? { ...t, discoverBy: "touch", light: { flame: true, heat: true } } : t,
      ),
    }),
  });
  const a = (await call("play_start", { entry: "invited" })).value;
  const b = (await call("play_join", { invitation: a.invitation })).value;
  type Friend = { token: string; personaId: string };
  const run = async (p: Friend, tool: string, args = {}) => {
    const { value, error, text } = await call(tool, { token: p.token, ...args });
    expect(error, text).toBe(false);
    return value;
  };
  const look = async (p: Friend) => (await run(p, "play_look")).look;
  const act = async (p: Friend, action: object) => {
    const answer = await run(p, "play_act", { action });
    expect(answer.outcome).toMatchObject({ status: "committed" });
    return answer.look;
  };
  const handle = "visitor-object-9";
  const carry = (p: Friend, actName: string, toId?: string) =>
    act(p, { kind: "carry", act: actName, thingId: handle, ...(toId && { toId }) });
  const undo = async (p: Friend) =>
    expect((await run(p, "play_undo")).outcome).toMatchObject({ status: "committed" });
  await act(a, { kind: "touch" });
  expect((await carry(a, "pickup")).inventory).toEqual([handle]);
  expect((await look(b)).people).toEqual([]);
  await act(a, { kind: "say", text: "Over here." });
  const heard = (await look(b)).people;
  expect(heard.map((person: { id: string }) => person.id)).toEqual([a.personaId]);
  expect(heard[0]).not.toHaveProperty("carrying");
  expect(
    (await run(a, "play_act", { action: { kind: "light", target: handle } })).outcome,
  ).toMatchObject({ status: "committed", text: "You lit Axe." });
  expect((await look(b)).people).toContainEqual(
    expect.objectContaining({ id: a.personaId, carrying: [{ id: handle, name: "Axe" }] }),
  );
  const refused = async (thingId: string) =>
    (await run(b, "carry", { act: "recall", thingId })).outcome;
  for (const id of [axe, "Axe", handle])
    expect(await refused(id)).toMatchObject({ code: "not-held" });
  await carry(a, "give", b.personaId);
  await act(b, { kind: "carry", act: "accept", thingId: (await look(b)).gifts[0].id });
  expect((await look(b)).inventory).toEqual([handle]);
  await undo(b);
  expect((await look(a)).inventory).toEqual([handle]);
  expect(await refused(handle)).toMatchObject({ code: "not-held" });
  await carry(a, "give", b.personaId);
  await act(b, { kind: "carry", act: "accept", thingId: (await look(b)).gifts[0].id });
  await carry(b, "drop");
  expect((await run(a, "carry", { act: "recall", thingId: handle })).outcome).toMatchObject({
    code: "not-held",
  });
  await carry(b, "pickup");
  await act(b, { kind: "go", exit: "north" });
  expect((await look(a)).people).toEqual([]);
  expect((await refused(handle)).code).toBe("not-at-entry");
  // What was given away comes back only with the new owner's leave. From afar the refusal names no owner.
  const calling = { kind: "carry", act: "recall", thingId: handle };
  expect((await run(a, "play_act", { action: calling })).outcome).toMatchObject({
    status: "refused",
    code: "unavailable",
  });
  await act(b, { kind: "own-allow", objectId: handle, to: a.personaId });
  const home = expect.objectContaining({ id: handle, name: "Axe" });
  expect((await carry(a, "recall")).things).toContainEqual(home);
  expect((await run(b, "scene")).perceived).toContain(
    `Guest ${a.personaId.slice("persona-guest-".length, "persona-guest-".length + 6)} called back Axe.`,
  );
  await undo(a);
  expect((await look(b)).inventory).toEqual([handle]);
  await run(b, "play_leave");
  expect((await carry(a, "recall")).things).toContainEqual(home);
  await undo(a);
  expect((await look(a)).things).not.toContainEqual(home);
  expect((await act(a, { kind: "go", exit: "north" })).things).toContainEqual(home);
});

it("calls a thing back out of a friend's bag and from one who stepped out", async ({
  onTestFinished,
}) => {
  const hammer = "beacon.hammer",
    chest = "beacon.chest";
  const { call } = await (await guestWorlds(onTestFinished))("bag", true, undefined, {
    time: "play",
    policy: ({ mobility }) => ({
      steppedOutBody: "out",
      mobility: {
        ...mobility,
        archetypes: mobility!.archetypes.map((k) =>
          k.id === "beacon.chest-kind" ? { ...k, mobility: "world" } : k,
        ),
      },
    }),
  });
  const { token: a, invitation } = (await call("play_start", { name: "Ada" })).value;
  const join = async (name: string) => (await call("play_join", { invitation, name })).value.token;
  const b = await join("Bo"),
    c = await join("Cy");
  const act = async (token: string, action: object) => {
    const { outcome } = (await call("play_act", { token, action })).value;
    expect(outcome, JSON.stringify([action, outcome])).toMatchObject({ status: "committed" });
  };
  const carry = (token: string, kind: string, thingId: string) =>
    act(token, { kind: "carry", act: kind, thingId });
  const seen = async (token: string) => (await call("play_look", { token })).value.perceived;
  await carry(b, "pickup", hammer);
  await act(b, { kind: "put", objectId: hammer, containerId: chest });
  await carry(b, "pickup", chest);
  await carry(a, "recall", hammer);
  for (const token of [b, c]) expect(await seen(token)).toContain("Ada called back Hammer.");
  await carry(b, "pickup", hammer);
  const stepped = (await call("play_leave", { token: b, stepOut: true })).value.outcome;
  expect(stepped, JSON.stringify(stepped)).toMatchObject({ status: "committed" });
  await carry(a, "recall", hammer);
});

it("calls back what two bore off together once the one who asked has left", async ({
  onTestFinished,
}) => {
  const hammer = "beacon.hammer";
  const { call } = await (await guestWorlds(onTestFinished))("borne", true, undefined, {
    time: "play",
    policy: { carrying: true },
    facts: [
      { subject: hammer, fact: "mass", value: 1800 },
      { subject: hammer, fact: "people", value: 2 },
    ],
  });
  const ada = (await call("play_start", { name: "Ada" })).value;
  const join = async (name: string) =>
    (await call("play_join", { invitation: ada.invitation, name })).value;
  const [bo, cy] = [await join("Bo"), await join("Cy")];
  const act = async ({ token }: any, action: object) => {
    const { value } = await call("play_act", { token, action });
    expect(value.outcome, JSON.stringify(action)).toMatchObject({ status: "committed" });
    return value.look;
  };
  await act(ada, { kind: "lift", objectId: hammer, personId: bo.personaId });
  await act(bo, { kind: "accept", help: "lift", objectId: hammer, personId: ada.personaId });
  await act(ada, { kind: "go", exit: "north" });
  await act(bo, { kind: "let-go" });
  await call("play_leave", { token: ada.token });
  const { things } = await act(cy, { kind: "carry", act: "recall", thingId: hammer });
  expect(things).toContainEqual(expect.objectContaining({ id: hammer }));
});
