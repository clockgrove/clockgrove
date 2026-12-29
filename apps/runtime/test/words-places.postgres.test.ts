// test-tier: 1
// test-seconds: 5.8
// test-claim: A guest's words obey exit restrictions and give repeatable passage with a follower.
// test-reason: Exercises the Worker, guest tools, referee choice and both PostgreSQL place owners.

import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";
import { act } from "./guest-word-case.js";

it("takes a guest through a permitted way in their own words", async ({ onTestFinished }) => {
  const climb = "Climb the stairs to the lantern.";
  const enter = "Go into the oil store.";
  const world = await (await guestWorlds(onTestFinished))("passage", true, undefined, {
    behavior: {
      places: [
        { placeId: "beacon.below", spaces: ["beacon.gallery", "beacon.hall"] },
        { placeId: "beacon.above", spaces: ["beacon.store", "beacon.tower"] },
      ],
    },
    refereeScript: {
      [enter]: act("move", { exit: "east" }),
      [climb]: act("move", { exit: "up" }),
    },
  });
  const { call } = world;
  const { token, personaId } = (await call("shared_join")).value;
  const friend = (await call("shared_join")).value;
  expect(friend.look.people).toContainEqual(expect.objectContaining({ id: personaId }));
  const follow = await call("shared_stand", {
    token: friend.token,
    instruction: { kind: "follow", personaId },
  });
  expect(follow.value.outcome.status).toBe("committed");
  const attempt = async (text: string, key: string) =>
    (await call("shared_attempt", { token, text, key })).value;
  expect((await attempt(enter, "store")).outcome).toMatchObject({
    status: "refused",
    code: "entry-denied",
  });
  expect((await call("shared_go", { token, exit: "north" })).value.outcome).toMatchObject({
    status: "committed",
    placeId: "beacon.gallery",
  });
  const first = await attempt(climb, "stairs");
  expect(first.outcome).toMatchObject({
    status: "committed",
    ruling: { act: { kind: "move", exit: "up" } },
    crossing: { spaceId: "beacon.store" },
    text: expect.stringMatching(/^You are on your way/u),
  });
  expect(first.unobserved).toEqual({ ok: false, error: "on-the-way" });
  const again = await attempt(climb, "stairs");
  expect(again.outcome).toEqual(first.outcome);
  expect(again.token).toEqual(expect.any(String));
  expect(again.token === token).toBe(false);
  const journal = journalOf(world);
  await expect
    .poll(async () =>
      (await journal.events())
        .filter(({ type }) => type.startsWith("place."))
        .map(({ type }) => type),
    )
    .toEqual(["place.departed", "place.arrived"]);
  const destination = (await call("shared_look", { token: again.token })).value;
  expect((await call("play_recap", { token: again.token })).value.attempts).toEqual([
    { words: enter, interpretation: { kind: "move", exit: "east" } },
    { words: climb, interpretation: { kind: "move", exit: "up" } },
  ]);
  expect(destination.people).toContainEqual(expect.objectContaining({ id: friend.personaId }));
  expect(destination.place).toMatchObject({
    id: "beacon.tower",
    name: "Lantern room",
  });
});
