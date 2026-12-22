import { expect, it } from "vitest";
import {
  disclosure,
  gold,
  guestWorlds,
  line,
  mark,
  moveNorth,
  pair,
  privateOnce,
  sharedOnce,
} from "./guest-shared-world.js";

const reused = {
  ok: false,
  status: 409,
  error: "key-reused",
  reason: "This key was already used for a different action; send a new key for a new action.",
};
const none = { changed: false, reason: "That action has no supported effect here.", disclosure };

it("answers a private game's keyed act once, across concurrent repeats and a restart, and refuses its key for another action", {
  timeout: 240_000,
}, async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const first = await start("keys", true);
  const { gameId, token } = (await first.call("start_game")).value;
  const act = (call: typeof first.call, action: Record<string, string>, key?: string) =>
    call("act", { gameId, token, action, ...(key !== undefined && { key }) });
  const recap = (call: typeof first.call) => call("recap", { gameId, token });

  // Answers given before the game acts bind the key too: a read, an unknown id, an invalid action.
  const examine = { kind: "examine", objectId: "beacon.desk" };
  const looked = await act(first.call, examine, "desk-1");
  expect(looked.error).toBeFalsy();
  const missing = { kind: "pickup", objectId: "beacon.nothing" };
  const unknown = await act(first.call, missing, "nothing-1");
  expect(unknown).toMatchObject({ error: true, value: { error: "unknown-id" } });
  expect(await act(first.call, missing, "nothing-1")).toEqual(unknown);
  const long = { kind: "attempt", text: "x".repeat(513) };
  const invalid = await act(first.call, long, "long-1");
  expect(invalid).toMatchObject({ error: true });
  expect(await act(first.call, long, "long-1")).toEqual(invalid);
  const opening = (await recap(first.call)).value;
  for (const used of ["nothing-1", "long-1"])
    expect(await act(first.call, { kind: "wait" }, used)).toMatchObject({
      error: true,
      value: reused,
    });
  expect((await recap(first.call)).value).toEqual(opening);

  const attempt = { kind: "attempt", text: privateOnce };
  const [one, two] = await Promise.all([
    act(first.call, attempt, "notch"),
    act(first.call, attempt, "notch"),
  ]);
  expect(two).toEqual(one);
  expect(one.structured).toMatchObject({ turn: 1, ruling: { ...mark, ...pair } });
  const unkeyed = await act(first.call, attempt);
  expect(unkeyed.structured).toMatchObject({ turn: 2, ruling: none });

  const golden = { kind: "attempt", text: gold };
  const ruled = await act(first.call, golden, "gold-1");
  expect(ruled.structured).toMatchObject({ turn: 3 });
  const settled = (await recap(first.call)).value;
  await first.close();
  const second = await start("keys", true);
  expect(await act(second.call, golden, "gold-1")).toEqual(ruled);
  expect((await recap(second.call)).value).toEqual(settled);

  const moved = await act(second.call, moveNorth, "north-1");
  expect(moved.structured).toMatchObject({ turn: 4 });
  const after = (await recap(second.call)).value;
  const again = await act(second.call, moveNorth, "north-1");
  expect(again).toEqual(moved);
  expect((await recap(second.call)).value).toEqual(after);
  const other = await act(second.call, { kind: "wait" }, "north-1");
  expect(other).toMatchObject({ error: true, value: reused });
  expect((await recap(second.call)).value).toEqual(after);
  expect(await act(second.call, examine, "desk-1")).toEqual(looked);
});

it("answers a shared guest's keyed say and attempt once, heard once, and refuses its key for another action", {
  timeout: 120_000,
}, async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call } = await start("open", true);
  const a = (await call("shared_join")).value;
  const b = (await call("shared_join")).value;

  const say = { token: a.token, text: "Hello there.", key: "hello-1" };
  const said = await call("shared_say", say);
  expect(said.value.outcome).toMatchObject({
    status: "committed",
    placeId: "beacon.hall",
    text: "You said: Hello there.",
  });
  expect((await call("shared_wait", { token: b.token })).value.speech).toEqual([
    line(a.personaId, "Hello there."),
  ]);
  // The repeat is the first answer as it was, and leaves what a has not heard yet unread.
  await call("shared_say", { token: b.token, text: "Hi back." });
  expect(await call("shared_say", say)).toEqual(said);
  expect((await call("shared_wait", { token: a.token })).value.speech).toContainEqual(
    line(b.personaId, "Hi back."),
  );
  for (const [tool, text] of [
    ["shared_emote", "waves."],
    ["shared_say", "Goodbye."],
  ] as const)
    expect(await call(tool, { token: a.token, text, key: "hello-1" })).toMatchObject({
      error: true,
      value: reused,
    });
  expect((await call("shared_wait", { token: b.token })).value.speech).toEqual([]);

  const chip = { token: a.token, text: sharedOnce, key: "chip-1" };
  const [one, two] = await Promise.all([
    call("shared_attempt", chip),
    call("shared_attempt", chip),
  ]);
  expect(one.value.outcome).toMatchObject({ status: "committed", ruling: mark });
  expect(two.value.outcome).toEqual(one.value.outcome);
  const unkeyed = await call("shared_attempt", { token: a.token, text: sharedOnce });
  expect(unkeyed.value.outcome).toMatchObject({ status: "committed", ruling: none });
});
