// test-tier: 0
// test-seconds: 2
// test-claim: Only the asked player can take custody, either party can end it and a departure or loss sets it down. Each act replays.
import { expect, it } from "vitest";
import { living, PLAYERS, type Player } from "./living-lighthouse.js";

const objectId = "beacon.hammer";
async function hall() {
  const world = await living((policy) => ({
    ...policy,
    carrying: true,
    spaces: policy.spaces.map(({ denyEntry: _, ...space }) => space),
    entities: policy.entities.map((item) =>
      item.id === "beacon.master" ? { ...item, manner: { heeds: ["hold"] } } : item,
    ),
  }));
  for (const who of ["ada", "bo", "cal"] as const) await world.join(who);
  const move = (who: Player, kind: string, extra = {}) =>
    world.act(who, "visitor.mobility", { action: { kind, objectId, ...extra } });
  const act = (who: Player, action: object) => world.act(who, "visitor.commons", { action });
  const ask = async (personId: string = PLAYERS.bo) => {
    const result = await act("ada", { kind: "ask-hold", objectId, personId });
    expect(result.refusal).toBeUndefined();
    return world.state().holdsFor![0]!.id;
  };
  const answer = (who: Player, kind: string, holdId: string) => act(who, { kind, holdId });
  expect((await move("ada", "pickup")).refusal).toBeUndefined();
  const holder = () => world.thing(objectId)?.heldBy;
  return { world, ask, answer, move, holder };
}

it("keeps consent specific to the request, protects the thing and returns it to its asker", async () => {
  const { world, ask, answer, move, holder } = await hall();
  const first = await ask();
  expect(holder()).toEqual({ kind: "persona", personaId: PLAYERS.ada });
  expect((await answer("cal", "accept-hold", first)).code).toBe("unavailable");
  await answer("bo", "decline-hold", first);
  expect(world.state().holdsFor).toBeUndefined();
  const id = await ask();
  expect((await answer("bo", "accept-hold", first)).code).toBe("unavailable");
  expect((await answer("bo", "accept-hold", id)).refusal).toBeUndefined();
  expect(holder()).toEqual({ kind: "persona", personaId: PLAYERS.bo });
  expect(
    (await move("bo", "give", { recipient: { kind: "persona", personaId: PLAYERS.cal } })).code,
  ).toBe("unavailable");
  expect((await answer("cal", "end-hold", id)).code).toBe("unavailable");
  await answer("bo", "end-hold", id);
  expect(holder()).toEqual({ kind: "persona", personaId: PLAYERS.ada });
  expect(world.state().holdsFor).toBeUndefined();
  const resident = await ask("beacon.master");
  expect(holder()).toEqual({ kind: "character", objectId: "beacon.master" });
  await answer("ada", "end-hold", resident);
  expect(holder()).toEqual({ kind: "persona", personaId: PLAYERS.ada });
});

it.each(["remote", "leave", "drop", "holder leaves"])(
  "sets down where the helper is on %s",
  async (end) => {
    const { world, ask, answer, move, holder } = await hall();
    const id = await ask();
    await answer("bo", "accept-hold", id);
    expect(holder()).toEqual({ kind: "persona", personaId: PLAYERS.bo });
    if (end === "remote") {
      await world.act("ada", "visitor.move", { exit: "north" });
      expect(world.body("ada")?.spaceId).toBe("beacon.gallery");
      expect(world.state().holdsFor?.[0]?.agreed).toBe(true);
      await answer("ada", "end-hold", id);
    } else if (end === "drop") await move("bo", "drop");
    else await world.act(end === "leave" ? "ada" : "bo", "visitor.leave", {});
    expect(world.state().holdsFor).toBeUndefined();
    expect(holder()).toBeUndefined();
    expect(world.thing(objectId)?.spaceId).toBe("beacon.hall");
  },
);
