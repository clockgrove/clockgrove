// test-tier: 1
// test-seconds: 45
// test-claim: Both starts require a player for a key, nested act fields replay, and overtaken waits and talk leave later speech unread.
// test-reason: The guest action store, MCP tools and PostgreSQL perception cursor must agree across overlapping calls.
import { expect, it } from "vitest";
import { guestWorlds, line } from "./guest-shared-world.js";
import { truthOf } from "./world-fixture.js";

it("starts nothing for a key alone through either tool", async ({ onTestFinished }) => {
  const { call, fixture } = await (await guestWorlds(onTestFinished))("starts", true);
  const count = async () =>
    Number(await truthOf(fixture as never)("SELECT count(*) FROM clockgrove_birth.kept_worlds"));
  for (const tool of ["start_world", "play_start"]) {
    const before = await count();
    const key = "ours";
    const refused = await call(tool, { key });
    expect(refused).toMatchObject({
      error: true,
      value: { ok: false, status: 409, error: "token-needed", token: expect.any(String) },
    });
    const { token } = refused.value;
    expect(await count()).toBe(before);
    const first = await call(tool, { token, key });
    expect(first.error).toBe(false);
    expect(first.value.world.worldId).toEqual(expect.any(String));
    expect((await call(tool, { token, key })).value.world).toEqual(first.value.world);
    expect(await count()).toBe(before + 1);
  }
});

it("replays nested fields inside an array but distinguishes array order", async ({
  onTestFinished,
}) => {
  const { call } = await (await guestWorlds(onTestFinished))("nested", true);
  const { token } = (await call("play_join")).value;
  const act = (action: object) => call("play_act", { token, key: "account", action });
  const second = { answer: "south", citation: "note-2" };
  const first = await act({
    kind: "game-account",
    gameId: "game-1",
    answers: [{ answer: "north", citation: "note-1" }, second],
  });
  // The game has not started. Its refusal is still this key's answer.
  expect(first.value.outcome.status).toBe("refused");
  const answer = { citation: "note-1", answer: "north" };
  const action = { answers: [answer, second], gameId: "game-1", kind: "game-account" };
  expect((await act(action)).value.outcome).toEqual(first.value.outcome);
  expect((await act({ ...action, answers: [second, answer] })).value).toMatchObject({
    status: 409,
    error: "key-reused",
  });
});

it("leaves later speech for the next act after takeover of a wait or talk", async ({
  onTestFinished,
}) => {
  let skew = 0;
  let pause: (() => Promise<void>) | undefined;
  const { call, world } = await (await guestWorlds(onTestFinished))("takeover", true, undefined, {
    tellDeeds: true,
    privateGameNow: () => Date.now() + skew,
    onGuestAction(step) {
      if (step !== "claim") return;
      const held = pause;
      pause = undefined;
      return held?.();
    },
  });
  const { token } = (await call("play_join")).value;
  const other = (await call("play_join")).value;
  for (const [key, action] of [
    ["wait", { kind: "wait" }],
    ["place", { kind: "wait", placeId: world.scope.spaceId }],
    ["talk", { kind: "talk", personId: "beacon.master", text: "Hello." }],
  ] as const) {
    const claimed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    pause = () => {
      claimed.resolve();
      return release.promise;
    };
    const act = () => call("play_act", { token, action, key });
    const lost = act();
    await Promise.race([
      claimed.promise,
      lost.then(() => {
        throw new Error("Act never claimed its key");
      }),
    ]);
    // Past the store's six-minute lease, as in guest-action-keys.
    skew += 6 * 60_000 + 1_000;
    const winner = await act();
    const text = "After " + key + ".";
    await call("shared_say", { token: other.token, text });
    release.resolve();
    const late = await lost;
    expect(
      winner.value.outcome?.status,
      key + " " + winner.value.error + " " + winner.value.reason,
    ).toBe(key === "talk" ? "committed" : "waited");
    expect(late.value.outcome).toEqual(winner.value.outcome);
    expect((await call("shared_wait", { token })).value.speech).toEqual([
      line(other.personaId, text),
    ]);
  }
});
