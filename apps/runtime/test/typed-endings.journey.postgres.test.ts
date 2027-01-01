// test-tier: 1
// test-seconds: 24
// test-reason: Exercises guest tools and saved referee answers on PostgreSQL.
// test-claim: Play warns before inferred endings, accepts explicit ones and refuses unseen travel without disclosing exits.
import { expect, it } from "vitest";
import { words as vigil } from "./guest-shared-words/games.js";
import { guestWorlds, journalOf } from "./guest-shared-world.js";
import { act } from "./guest-word-case.js";

const policy = "policy" in vigil ? vigil.policy : undefined;
const start = { kind: "game-start", game: "vigil" };
const give = { kind: "game-give-up", gameId: "game-1" };
const agree = { kind: "game-agree", gameId: "game-2" };
const once = (choice: ReturnType<typeof act>) => [choice, { kind: "none" }];

it("confirms typed endings against the original words and room without asking again", async ({
  onTestFinished,
}) => {
  const world = await (await guestWorlds(onTestFinished))("ending", true, undefined, {
    policy: ({ spaces }) => ({
      ...policy,
      spaces: spaces.map((room) => (room.id === "beacon.gallery" ? { ...room, dark: true } : room)),
    }),
    refereeScript: {
      "I'm done here": act("leave"),
      Onward: act("move", { exit: "north" }),
      Fly: { kind: "none" },
      "I concede": once(act(give.kind, { gameId: give.gameId })),
      "Let's stop": once(act(agree.kind, { gameId: agree.gameId })),
      "Take it home": once(act("leave")),
    },
  });
  const { call } = world;
  const { token } = (await call("play_join")).value;
  const play = async (fields: object) =>
    (await call("play_act", { token, ...fields })).value.outcome;
  const { events } = journalOf(world);
  const warn = async (words: string, reason: string) => {
    const before = await events();
    const answer = await play({ words });
    expect(answer).toMatchObject({
      status: "refused",
      code: "confirmation-required",
      reason,
      confirm: expect.any(String),
    });
    expect(answer.confirm).not.toMatch(/:act$/u);
    expect(await events()).toEqual(before);
    return answer.confirm;
  };
  const leave = "Leave this world and stop playing in it?";
  const confirm = await warn("I'm done here", leave);
  const mismatch = {
    status: "refused",
    code: "invalid-input",
    reason: "This confirmation does not match the warned act.",
  };
  expect(await play({ words: "Fly", confirm })).toMatchObject(mismatch);
  expect(await play({ words: "Onward" })).toMatchObject({ status: "committed" });
  expect(await play({ words: "I'm done here", confirm })).toMatchObject(mismatch);
  const other = (await call("play_join")).value.token;
  for (const [choice, words, reason, carry] of [
    [give, "I concede", "Give up the game of Vigil?", "pickup"],
    [agree, "Let's stop", "Agree to stop the game of Vigil?", "drop"],
    [{ kind: "leave" }, "Take it home", leave, "pickup"],
  ] as const) {
    if (choice.kind !== "leave") {
      expect(await play({ action: start })).toMatchObject({ status: "committed" });
      const none = await play({ words: "Fly" });
      expect(none).toMatchObject({ status: "refused", code: "no-effect" });
      expect(none.reason).toContain("You could");
      expect(none.reason).not.toMatch(/leave this whole world|give up the game|agree to stop/iu);
    }
    const confirmation = await warn(words, reason);
    const action = {
      kind: "carry",
      act: carry,
      thingId: "beacon.axe-01",
    };
    expect((await call("play_act", { token: other, action })).value.outcome).toMatchObject({
      status: "committed",
    });
    expect(await play({ words, confirm: confirmation })).toMatchObject({
      status: "committed",
      ruling: { act: choice },
    });
  }
});

it("plays explicit endings immediately", async ({ onTestFinished }) => {
  const { call } = await (await guestWorlds(onTestFinished))("explicit", true, undefined, {
    policy: { ...policy },
  });
  const { token } = (await call("play_join")).value;
  for (const choice of [give, agree]) {
    const began = (await call("play_act", { token, action: start })).value;
    expect(began.may.act).toContainEqual(choice);
    expect((await call("play_act", { token, action: choice })).value.outcome).toMatchObject({
      status: "committed",
    });
  }
  expect((await call("play_leave", { token })).value.outcome).toMatchObject({
    status: "committed",
  });
});

it("refuses unseen ways identically and keeps remembered ways open", async ({ onTestFinished }) => {
  const { call } = await (await guestWorlds(onTestFinished))("dark", true, undefined, {
    policy: ({ spaces }) => ({
      spaces: spaces.map((room) => {
        if (room.id === "beacon.hall")
          return { ...room, dark: true, exits: room.exits.map((exit) => ({ ...exit, lit: true })) };
        return room.id === "beacon.gallery" ? { ...room, dark: true } : room;
      }),
    }),
    refereeScript: {
      "Go deeper": act("unseen-way"),
      "Take the lit way": act("move", { exit: "north" }),
      "Go up": act("unseen-way"),
      "Go down": act("unseen-way"),
      "Go back": act("move", { exit: "south" }),
    },
  });
  const { token } = (await call("play_join")).value;
  const play = async (fields: object) => (await call("play_act", { token, ...fields })).value;
  const refused = {
    status: "refused",
    code: "too-dark",
    reason: "It is too dark to find that way.",
  };
  // Even with every way lit, the same choice must be available.
  expect((await play({ words: "Go deeper" })).outcome).toMatchObject(refused);
  const dark = await play({ words: "Take the lit way" });
  expect(dark.outcome).toMatchObject({
    status: "committed",
    ruling: { act: { kind: "move", exit: "north" } },
  });
  expect(dark.may.act).toContainEqual({ kind: "go", exit: "south" });
  expect(dark.may.act).not.toContainEqual({ kind: "go", exit: "up" });
  expect(dark.may.act).not.toContainEqual({ kind: "unseen-way" });
  for (const words of ["Go up", "Go down"])
    expect((await play({ words })).outcome).toMatchObject(refused);
  expect((await play({ words: "Go back" })).outcome).toMatchObject({
    status: "committed",
    ruling: { act: { kind: "move", exit: "south" } },
  });
});
