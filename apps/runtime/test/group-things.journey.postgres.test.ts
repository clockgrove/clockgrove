// test-tier: 1
// test-seconds: 25
// test-claim: Friends see an open find, learn a gift and recall held and abandoned things, with undo.
// test-reason: The admitted recipient, views and undo depend on the served PostgreSQL world.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("shares a find, returns it from a friend or a distant floor and rewinds both", async ({
  onTestFinished,
}) => {
  const axe = "beacon.axe-01";
  const { call } = await (await guestWorlds(onTestFinished))("friends", true, undefined, {
    time: "play",
    policy: ({ entities }) => ({
      entities: entities.map((t) => (t.id === axe ? { ...t, discoverBy: "touch" } : t)),
    }),
  });
  const a = (await call("start_world", { entry: "invited" })).value;
  const b = (await call("enter_world", { invitation: a.invitation })).value;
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
  expect((await look(b)).people).toContainEqual(
    expect.objectContaining({ id: a.personaId, carrying: [{ id: handle, name: "Axe" }] }),
  );
  const refused = async (thingId: string) =>
    (await run(b, "shared_carry", { act: "recall", thingId })).outcome;
  for (const id of [axe, "Axe", handle])
    expect(await refused(id)).toMatchObject({ code: "not-held" });
  await carry(a, "give", b.personaId);
  expect((await look(b)).inventory).toEqual([handle]);
  await undo(a);
  expect((await look(a)).inventory).toEqual([handle]);
  expect(await refused(handle)).toMatchObject({ code: "not-held" });
  await carry(a, "give", b.personaId);
  await carry(b, "drop");
  expect((await run(a, "shared_carry", { act: "recall", thingId: handle })).outcome).toMatchObject({
    code: "not-held",
  });
  await carry(b, "pickup");
  await act(b, { kind: "go", exit: "north" });
  expect((await look(a)).people).toEqual([]);
  expect((await refused(handle)).code).toBe("not-at-entry");
  const home = expect.objectContaining({ id: handle, name: "Axe" });
  expect((await carry(a, "recall")).things).toContainEqual(home);
  expect((await run(b, "shared_look")).perceived).toContain(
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
