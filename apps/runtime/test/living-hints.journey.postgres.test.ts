// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 7
// test-claim: Recaps describe goals without targets and guest hints release only cleared hints and refusals.
import { expect, it } from "vitest";
import { guestWorlds, journalOf, poster } from "./guest-shared-world.js";

it("summarizes hidden goals and screens hints and authored refusals", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const game = {
    about: "Look around.",
    players: { min: 1, max: 2 },
    start: { on: "players" },
    endings: [
      {
        id: "late",
        name: "Late",
        how: "Five minutes pass.",
        says: "Time is up.",
        when: { is: "elapsed", ms: 300000 },
        result: "neither",
      },
    ],
  };
  const nudge = "Look again.";
  const pointer = "Speak to the pilot in the tower.";
  const answer = "Take the hidden key.";
  const plain = "You are on your own.";
  const host = await start("help", true, undefined, {
    time: "play",
    refereeScript: {
      [plain]: { kind: "act", act: {}, answers: { first: "no" } },
      [nudge]: { kind: "act", act: {}, answers: { first: "no" } },
      [pointer]: { kind: "act", act: {}, answers: { first: "yes" } },
      [answer]: { kind: "act", act: {}, answers: { first: "unknown" } },
    },
    policy: (policy) => ({
      entities: policy.entities.map((item) =>
        item.id === "beacon.axe-01" ? { ...item, discoverBy: "touch" } : item,
      ),
      games: [
        {
          ...game,
          id: "guided",
          name: "Guided",
          hints: [{ nudge, pointer, answer }],
          hintFallback: "Think it over.",
        },
        { ...game, id: "alone", name: "Alone", noHints: plain },
        {
          ...game,
          id: "secret",
          name: "Secret",
          noHints: pointer,
          endings: [
            {
              id: "find",
              name: "Tower",
              how: "Bring the Axe to the tower.",
              says: "Done.",
              when: {
                is: "all",
                of: [
                  { is: "player-in", space: "beacon.tower" },
                  { is: "player-holds", thing: "beacon.axe-01" },
                ],
              },
              result: "win",
            },
          ],
        },
      ],
    }),
  });
  const {
    call,
    world: { scope },
  } = host;
  async function begin(game: string) {
    const { token } = (await call("play_join")).value;
    const began = await call("play_act", { token, action: { kind: "game-start", game } });
    expect(began.value.outcome, began.text).toMatchObject({ status: "committed" });
    return {
      token,
      ask: async (level: string) => (await call("play_hint", { token, level })).value,
    };
  }
  const { ask, token: guided } = await begin("guided");
  const toggle = async (assists: boolean) =>
    (await call("play_hint", { token: guided, assists })).value;
  expect(await toggle(false)).toMatchObject({ assists: false, may: { act: [] } });
  const off = { status: "refused", code: "hints-off", reason: "Assists are off." };
  expect((await ask("nudge")).outcome).toEqual(off);
  expect((await call("play_hint", { token: guided, backTo: "beacon.hall" })).value.outcome).toEqual(
    off,
  );
  const { ask: alone } = await begin("alone");
  expect((await alone("nudge")).outcome).toEqual({
    status: "refused",
    code: "no-hint",
    reason: "You are on your own.",
  });
  expect((await call("play_look", { token: guided })).value).toMatchObject({
    assists: false,
    may: { act: [] },
  });
  expect(await toggle(true)).toMatchObject({
    assists: true,
    may: { act: expect.arrayContaining([{ kind: "wait" }]) },
  });
  expect((await ask("nudge")).hint.text).toBe("Look again.");
  expect((await ask("pointer")).hint.text).toBe("Think it over.");
  expect((await ask("answer")).hint.text).toBe("Think it over.");
  const { token, ask: secret } = await begin("secret");
  const recap = (await call("play_recap", { token })).value;
  expect(recap.games[0].endsWhen[0]).toEqual({
    by: "goal",
    who: "any",
    result: "win",
    others: "neither",
    how: "The game ends when (a player reaches a place and a player holds an object).",
  });
  expect(JSON.stringify(recap)).not.toMatch(/beacon\.tower|beacon\.axe-01|\baxe\b/i);
  const withheld = {
    status: "refused",
    code: "no-hint",
    reason: "Nobody here has a hint to give.",
  };
  expect((await secret("nudge")).outcome).toEqual(withheld);
  const { history } = (await call("play_hint", { token, history: true })).value;
  expect(history[0]).toMatchObject({
    outcome: "refused",
    text: withheld.reason,
  });
  expect(history[0]).not.toHaveProperty("ruling");
  expect(history[0]).not.toHaveProperty("modelStatus");
  const owned = await poster(host.world.origin)(
    "/v1/runtime/visitors/hint-history",
    { version: 1, ...scope },
    host.world.owner.credential,
  );
  expect(((await owned.json()) as { history: object[] }).history[0]).toEqual({
    ...history[0],
    ruling: "spoiler",
    modelStatus: "invalid",
  });
  await journalOf(host).read("SELECT clockgrove.configure_referee($1,$2,false,0)", [
    scope.tenantId,
    scope.worldId,
  ]);
  expect((await ask("nudge")).hint.text).toBe("Think it over.");
  expect((await alone("nudge")).outcome).toEqual(withheld);
});
