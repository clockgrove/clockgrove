// test-tier: 1
// test-seconds: 10
// test-claim: A silent player is absent from a dark roster, ownership and leadership until heard.
// test-reason: Private leadership and visitor memory meet at the running world's look route.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("names only introduced players in a dark look", async ({ onTestFinished }) => {
  const words = "Whisper to Ada that I heard her.";
  const desk = "beacon.desk";
  const { call } = await (await guestWorlds(onTestFinished))("dark-people", true, undefined, {
    time: "either",
    refereeScript: { [words]: { kind: "act", act: { kind: "whisper", to: "*" } } },
    policy: ({ spaces, entities }) => ({
      maximumPlayers: 4,
      spaces: spaces.map((room) => ({ ...room, dark: true })),
      entities: entities.map((item) =>
        item.id === desk ? { ...item, discoverBy: "touch" } : item,
      ),
    }),
  });
  const play = async (tool: string, args: Record<string, unknown>) => {
    const { error, text, value } = await call(tool, args);
    expect(error, text).toBe(false);
    return value;
  };
  const town = await play("play_join", {});
  const ada = await play("play_start", {
    token: town.token,
    name: "Ada",
    time: "play",
    key: "ours",
  });
  const act = async (token: string, action: object) => {
    const result = await play("play_act", { token, action });
    expect(result.outcome, JSON.stringify(result.outcome)).toMatchObject({ status: "committed" });
    return result;
  };
  const touched = await act(ada.token, { kind: "touch" });
  const handle = touched.look.things.find((one: { name: string }) => one.name === "Desk").id;
  await act(ada.token, { kind: "own-claim", objectId: handle });
  const join = (name: string) => play("play_join", { invitation: ada.invitation, name });
  const bo = await join("Bo");
  await join("Cy");
  await act(bo.token, { kind: "touch" });
  const look = async () => (await play("play_look", { token: bo.token })).look;
  const before = await look();
  const listed = async () => (await play("play_worlds", { token: bo.token })).worlds[0].people;
  expect(await listed()).toEqual([]);
  expect(before.people ?? []).toEqual([]);
  expect(before.leader).toBeUndefined();
  expect(before.owners).toMatchObject([{ id: handle, whose: "Someone" }]);
  expect(JSON.stringify(before)).not.toContain("Ada");
  await act(ada.token, { kind: "say", text: "Over here." });
  const leader = { id: ada.personaId, name: "Ada" };
  expect(await listed()).toEqual(["Ada"]);
  for (const view of [await look(), await look()]) {
    expect(view.people).toEqual([{ ...leader, kind: "visitor" }]);
    expect(view.owners).toMatchObject([{ id: handle, whose: "Ada" }]);
    expect(view.leader).toEqual(leader);
  }
  await act(ada.token, { kind: "say", text: "Still here." });
  const whispered = await play("play_act", { token: bo.token, words });
  expect(whispered.outcome, JSON.stringify(whispered.outcome)).toMatchObject({
    status: "committed",
    ruling: { act: { kind: "whisper", to: ada.personaId } },
  });
});
