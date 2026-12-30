// test-tier: 1
// test-seconds: 9.6
// test-claim: A gift in darkness gives no sight, and a lit drop can be named and taken by a stranger.
// test-reason: Three separately admitted visitors share one journal through the guest tools.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("reveals a drop to everyone in light but gives no sight with a dark gift", async ({
  onTestFinished,
}) => {
  const lamp = "beacon.hammer",
    handle = "visitor-object-9";
  const { call } = await (await guestWorlds(onTestFinished))("find", true, undefined, {
    time: "play",
    facts: [{ subject: "beacon.hall", fact: "sky", value: "covered" }],
    policy: ({ entities, spaces }) => ({
      spaces: spaces.map((s) => (s.id === "beacon.hall" ? { ...s, dark: true } : s)),
      entities: entities.map((t) =>
        t.id === "beacon.axe-01"
          ? { ...t, discoverBy: "touch", description: "A blue blade." }
          : t.id === lamp
            ? { ...t, light: { flame: true, heat: true } }
            : t,
      ),
    }),
  });
  const join = async () => (await call("shared_join")).value;
  const a = await join(),
    b = await join(),
    c = await join();
  type Player = { token: string };
  const look = async ({ token }: Player) => (await call("shared_look", { token })).value;
  const act = async ({ token }: Player, action: object) => {
    const result = await call("play_act", { token, action });
    expect(result.value.outcome, result.text).toMatchObject({ status: "committed" });
  };
  const carry = (who: Player, actName: string, thingId = handle, toId?: string) =>
    act(who, { kind: "carry", act: actName, thingId, ...(toId && { toId }) });
  await act(a, { kind: "touch" });
  await carry(a, "pickup");
  await carry(a, "give", handle, b.personaId);
  await carry(b, "accept", (await look(b)).gifts[0].id);
  const dark = await look(b);
  expect(dark.carried).toEqual([{ id: handle, name: "Axe", description: "You cannot see it." }]);
  expect(JSON.stringify(dark)).not.toContain("blue blade");
  await carry(b, "drop");
  expect((await look(c)).things).not.toContainEqual(expect.objectContaining({ id: handle }));
  await carry(a, "pickup", lamp);
  await act(a, { kind: "light", target: lamp });
  const axe = { id: handle, name: "Axe", description: "A blue blade." };
  expect((await look(c)).things).toContainEqual(axe);
  // The gift stays Bo's after the drop, so a third player needs Bo's leave.
  const taking = { kind: "carry", act: "pickup", thingId: handle };
  expect((await call("play_act", { token: c.token, action: taking })).value.outcome).toMatchObject({
    status: "refused",
    code: "not-yours",
  });
  await act(b, { kind: "own-allow", objectId: handle, to: c.personaId });
  await act(c, taking);
  expect((await look(c)).carried).toEqual([axe]);
});
