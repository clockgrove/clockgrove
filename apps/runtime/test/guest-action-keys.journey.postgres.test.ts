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
  const repeated = await call("shared_say", say);
  expect(repeated.value.outcome).toEqual(said.value.outcome);
  expect((await call("shared_wait", { token: b.token })).value.speech).toEqual([
    line(a.personaId, "Hello there."),
  ]);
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
