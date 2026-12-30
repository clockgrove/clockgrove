// test-tier: 1
// test-seconds: 45
// test-claim: Only the two friends see an ask and its refusal; whoever is there sees custody and its outcome, including a remote return request and a departure. A resident can take custody and undo restores it.
// test-reason: Exercises model-free guest tools across town and private PostgreSQL journals.
import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";

it("holds for friends in a town and undoes a resident handoff in private", async ({
  onTestFinished,
}) => {
  const objectId = "beacon.hammer";
  const keeper = "beacon.master";
  const world = await (await guestWorlds(onTestFinished))("hold", true, undefined, {
    time: "either",
    modelsOff: true,
    policy: ({ entities, spaces, mobility }) => ({
      mobility: {
        ...mobility!,
        bindings: [
          ...mobility!.bindings,
          {
            policyId: "handsOff",
            policyVersion: "1",
            scopeType: "role",
            scopeId: "handsOff",
            rules: { give: "deny" },
          },
        ],
      },
      carrying: true,
      spaces: spaces.map(({ denyEntry: _, ...space }) => space),
      entities: entities.map((e) => (e.id === keeper ? { ...e, manner: { heeds: ["hold"] } } : e)),
    }),
  });
  const run = async (tool: string, args: Record<string, unknown>) => {
    const { error, text, value } = await world.call(tool, args);
    expect(error, text).toBe(false);
    return value;
  };
  const join = (name: string) => run("play_join", { name });
  const a = await join("Ada"),
    b = await join("Bo"),
    c = await join("Cy");
  type Player = { token: string };
  const look = ({ token }: Player) => run("play_look", { token });
  const act = async ({ token }: Player, action: object | string) => {
    const answer = await run("play_act", {
      token,
      ...(typeof action === "string" ? { words: action } : { action }),
    });
    expect(answer.outcome, answer.outcome.reason).toMatchObject({ status: "committed" });
    return answer;
  };
  const pickup = { kind: "carry", act: "pickup", thingId: objectId };
  const ask = { kind: "ask-hold", personId: b.personaId, objectId };
  const notice = (answer: { items: unknown[] }, text: string) =>
    expect(answer.items).toContainEqual(
      expect.objectContaining({ category: "holding", private: true, text }),
    );
  const own = await run("play_start", { name: "Di", entry: "one", time: "own" });
  const resident = { ...ask, personId: keeper };
  const carrying = await act(own, pickup);
  const held = await act(own, resident);
  expect(carrying.may.act).toContainEqual(resident);
  expect(held.look.holdsFor).toMatchObject([
    { agreed: true, helper: { id: keeper }, name: "Hammer" },
  ]);
  expect(held.look.inventory).toBeUndefined();
  const undone = await run("play_undo", { token: own.token });
  expect(undone.outcome).toMatchObject({ status: "committed", undone: { acts: 1 } });
  expect(undone.look.holdsFor).toBeUndefined();
  expect(undone.look.inventory).toEqual([objectId]);
  const first = await act(a, pickup);
  expect(first.look.holdChoices).toContainEqual({
    act: ask,
    says: "ask Bo to hold Hammer for you",
  });
  await act(a, "Ask Bo to hold Hammer for me.");
  expect(first.may.act).toContainEqual(ask);
  const pending = await look(b);
  expect(pending.look.holdsFor).toMatchObject([
    { name: "Hammer", asker: { name: "Ada" }, agreed: false },
  ]);
  notice(pending, "Ada asks you to hold Hammer. You can accept or decline.");
  const { holdId } = pending.look.holdsFor[0];
  expect(pending.may.act).toContainEqual({ kind: "accept-hold", holdId });
  expect(pending.may.act).toContainEqual({ kind: "decline-hold", holdId });
  await act(b, "decline to hold Hammer for Ada");
  notice(await look(a), "Bo declines to hold Hammer for Ada.");
  const agree = async (checkBoth = false) => {
    await act(a, ask);
    const offer = await look(b);
    const accept = offer.may.act.find(({ kind }: { kind: string }) => kind === "accept-hold");
    const accepted = await act(b, accept);
    expect(accepted.look.inventory).toEqual([objectId]);
    for (const answer of checkBoth ? [accepted, await look(a)] : [accepted]) {
      expect(answer.look.holdsFor).toMatchObject([
        { agreed: true, asker: { name: "Ada" }, helper: { name: "Bo" }, name: "Hammer" },
      ]);
      notice(answer, "Bo is holding Hammer for Ada.");
    }
    return { kind: "end-hold", holdId: accept.holdId };
  };
  const end = await agree(true);
  const bystander = await look(c);
  expect(bystander.look.holdsFor).toBeUndefined();
  expect(JSON.stringify(bystander)).not.toContain(end.holdId);
  expect(bystander.items).not.toContainEqual(expect.objectContaining({ category: "holding" }));
  // Whoever stands there sees it change hands, and never hears what the two asked or refused.
  const saw = async (text: string) => expect((await look(c)).perceived).toContain(text);
  expect(bystander.perceived).toContain("Bo is holding Hammer for Ada.");
  expect(bystander.perceived.join(" ")).not.toMatch(/asks|declines/);
  expect(
    (await run("play_act", { token: c.token, action: { ...pickup, act: "recall" } })).outcome,
  ).toMatchObject({ status: "refused", code: "unavailable" });
  expect(
    (
      await run("play_act", {
        token: b.token,
        action: { ...pickup, act: "give", toId: c.personaId },
      })
    ).outcome,
  ).toMatchObject({
    status: "refused",
    reason: "That is being held for someone. End the holding first.",
  });
  expect((await look(b)).may.act).toContainEqual(end);
  notice(await act(b, "end holding Hammer for Ada"), "Bo gives Hammer back to Ada.");
  const back = await look(a);
  notice(back, "Bo gives Hammer back to Ada.");
  expect(back.look.inventory).toEqual([objectId]);
  await saw("Bo gives Hammer back to Ada.");
  const remote = await agree();
  const away = await act(a, { kind: "go", exit: "north" });
  expect(away.may.act).toContainEqual(remote);
  const down = "Hammer is set down where Bo stands.";
  notice(await act(a, remote), down);
  notice(await look(b), down);
  await saw(down);
  await act(a, { kind: "go", exit: "south" });
  await act(a, pickup);
  await agree();
  await run("play_leave", { token: b.token });
  const alone = await look(a);
  notice(alone, down);
  expect(alone.look.holdsFor).toBeUndefined();
  await act(a, pickup);
  await journalOf(world).replays();
});
