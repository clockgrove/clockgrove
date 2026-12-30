// test-tier: 1
// test-seconds: 10
// test-reason: Two guests and the owner's journal use the same private PostgreSQL world.
// test-claim: Concurrent guest acts on both sides of an undo replay to the live world.
import { expect, it } from "vitest";
import { guestScope, guestWorlds, poster } from "./guest-shared-world.js";

it("replays simultaneous guest moves before and after undo", async ({ onTestFinished }) => {
  const { call, world } = await (await guestWorlds(onTestFinished))("moves", true, undefined, {
    time: "play",
  });
  const { token, invitation } = (await call("play_start")).value;
  const friend = (await call("play_join", { invitation })).value.token;
  const scope = await guestScope(world.origin, token);
  const move = async (who: string, exit: string, placeId: string) => {
    const result = await call("play_act", { token: who, action: { kind: "go", exit } });
    expect(result.value.outcome).toMatchObject({ status: "committed", placeId });
  };
  await Promise.all([token, friend].map((who) => move(who, "north", "beacon.gallery")));
  const asked = (await call("play_undo", { token })).value.outcome;
  const together = asked.code === "agreement-needed";
  const undone = together
    ? (await call("play_undo", { token: friend, answer: "agree", undoId: asked.undoId })).value
        .outcome
    : asked;
  expect(undone).toMatchObject({ status: "committed", undone: { acts: together ? 2 : 1 } });
  await Promise.all([
    move(token, "north", "beacon.gallery"),
    together ? move(friend, "north", "beacon.gallery") : move(friend, "up", "beacon.tower"),
  ]);
  const journal = async (body = {}) => {
    const response = await poster(world.origin)(
      "/v1/runtime/journal",
      { schemaVersion: 1, ...scope, ...body },
      world.owner.credential,
    );
    expect(response.ok).toBe(true);
    return (await response.json()) as { journalHead: string; replay?: object };
  };
  const { journalHead } = await journal();
  expect((await journal({ replayTo: journalHead })).replay).toMatchObject({
    status: "replayed",
    matchesLive: true,
  });
});
