// test-tier: 1
// test-seconds: 45
// test-claim: Both starts require a player for a key, nested act fields replay, and overtaken waits and talk leave later speech unread.
// test-reason: The guest action store, MCP tools and PostgreSQL perception cursor must agree across overlapping calls.
import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { GUEST_ACTION_CLAIM_MS } from "../src/guest-actions.js";
import { guestWorlds, line } from "./guest-shared-world.js";
import { truthOf } from "./world-fixture.js";

it("starts nothing for a key alone through either tool", async ({ onTestFinished }) => {
  const { call, fixture } = await (await guestWorlds(onTestFinished))("starts", true);
  const count = async () =>
    Number(await truthOf(fixture as never)("SELECT count(*) FROM clockgrove_birth.kept_worlds"));
  for (const tool of ["play_start", "play_start"]) {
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
  const words = "Good evening everyone!";
  let saves = 0;
  const { call, state } = await (await guestWorlds(onTestFinished))("takeover", true, undefined, {
    tellDeeds: true,
    refereeScript: { [words]: { kind: "act", act: { kind: "say" } } },
    guestNow: () => Date.now() + skew,
    onGuestAction(step, key) {
      if (key === "speech" ? step !== "bytes" || ++saves !== 2 : step !== "claim") return;
      const held = pause;
      pause = undefined;
      return held?.();
    },
  });
  const { token, look } = (await call("play_join")).value;
  const other = (await call("play_join")).value;
  for (const [key, action] of [
    ["speech", { kind: "attempt", text: words }],
    ["wait", { kind: "wait" }],
    ["place", { kind: "wait", placeId: look.place.id }],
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
    if (key === "speech") {
      const [directory] = await readdir(join(state, "visitors"));
      using db = new DatabaseSync(join(state, "visitors", directory!, "visitors.sqlite"));
      const row = db
        .prepare("SELECT bytes FROM guest_actions WHERE key = ?")
        .get(createHash("sha256").update(JSON.stringify("speech")).digest("hex"));
      expect(row?.bytes).toContain("visitor.referee");
      expect(row?.bytes).not.toContain(words);
    }
    skew += GUEST_ACTION_CLAIM_MS + 1;
    const winner = await act();
    const text = "After " + key + ".";
    await call("say", { token: other.token, text });
    release.resolve();
    const late = await lost;
    expect(winner.value.outcome?.status, key).toBe(
      key === "talk" || key === "speech" ? "committed" : "waited",
    );
    expect.soft(late.value.outcome, key).toEqual(winner.value.outcome);
    const heard = (await call("wait", { token })).value.speech;
    expect.soft(heard, key).toEqual([line(other.personaId, text)]);
  }
});
