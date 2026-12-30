// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 15
// test-claim: A living client sees skill stakes, a warning and a missing piece without confirming the act.
import { expect, expectTypeOf, it } from "vitest";
import { LivingWorldClient } from "../../../packages/client/src/index.js";
import { guestWorlds, journalOf } from "./guest-shared-world.js";

it("previews a warned strike with one result blocked by a private hand", async ({
  onTestFinished,
}) => {
  const pieces = ["secret-elm", "secret-ash"];
  const world = await (await guestWorlds(onTestFinished))("stakes", true, undefined, {
    time: "play",
    policy: ({ entities }) => ({
      entities: entities.map((item) =>
        item.id === "beacon.desk" ? { ...item, irreversibleUses: ["strike"] } : item,
      ),
      holdings: [
        {
          id: "wood",
          stream: "weather",
          game: "craft",
          pieces: pieces.map((id) => ({ id, name: id })),
          deal: 1,
          outside: "nothing",
        },
      ],
      games: [
        {
          id: "craft",
          name: "Craft",
          about: "Work the wood.",
          players: { min: 1, max: 1 },
          start: { on: "players" },
          needs: pieces.map((piece) => ({
            piece,
            when: { kind: "skill", test: "carve", result: "good" },
            refusal: "You need both woods.",
          })),
          tests: [
            {
              id: "carve",
              act: { kind: "use", targetId: "beacon.desk", use: "strike" },
              does: "Carve the desk.",
              good: { happens: true, words: "A clean cut." },
              fair: { happens: true, words: "A dent." },
              poor: { happens: false, words: "You miss." },
            },
          ],
          score: {
            name: "Craft",
            points: [
              { id: "dent", worth: 1, when: { is: "tried", test: "carve", result: "fair" } },
              { id: "walk", worth: 1, when: { is: "player-in", space: "beacon.gallery" } },
            ],
          },
          endings: [
            {
              id: "done",
              name: "Done",
              how: "Make a dent.",
              says: "Finished.",
              when: { is: "score", atLeast: 1 },
              result: "win",
            },
          ],
        },
      ],
    }),
  });
  const { client, call } = world;
  const { token } = (await call("play_join")).value;
  const started = (await call("play_act", { token, action: { kind: "game-start", game: "craft" } }))
    .value;
  const { gameId } = started.may.inputs.find((a: { kind: string }) => a.kind === "try");
  const strike = {
    gameId,
    act: "use",
    thingId: "beacon.hammer",
    targetId: "beacon.desk",
    use: "strike",
  } as const;
  const { head } = journalOf(world);
  const before = await head();
  expect(before).toBeDefined();
  for (const [name, args, reason] of [
    ["shared_try", { ...strike, result: "fair", exit: "up" }, "use does not take exit."],
    ["shared_order", { act: "hear", place: "beacon.gallery" }, "hear does not take place."],
    [
      "shared_carry",
      { act: "pickup", thingId: strike.thingId, toId: "beacon.master" },
      "pickup does not take toId.",
    ],
  ] as const) {
    expect(await call(name, { token, ...args })).toMatchObject({
      error: true,
      value: { status: 422, error: "invalid_tool_input", reason },
    });
  }
  expect(await head()).toEqual(before);

  const living = new LivingWorldClient(client);
  const preview = await living.act(token, {
    action: { kind: "try", ...strike, result: "preview" },
  });
  if (!preview.ok) throw new Error(preview.reason);
  const { outcome } = preview.value;
  if (outcome.status !== "preview") throw new Error(JSON.stringify(outcome));
  const { good, fair } = outcome.stakes.results;
  if (!("code" in good) || !("score" in fair))
    throw new Error("Expected a blocked and a scored result");
  expectTypeOf(good.code).toEqualTypeOf<"needs-piece">();
  expectTypeOf(fair.score).toEqualTypeOf<number | undefined>();
  expectTypeOf(outcome.stakes.warning?.reason).toEqualTypeOf<string | undefined>();
  const warning = { code: "confirmation-required", reason: "This will permanently change Desk." };
  expect(outcome.stakes).toEqual({
    test: "carve",
    does: "Carve the desk.",
    warning,
    results: {
      good: { code: "needs-piece", reason: "You need both woods." },
      fair: { happens: true, words: "A dent.", score: 1, ending: "win" },
      poor: { happens: false, words: "You miss.", score: 0, ending: null },
    },
  });
  expect((await call("shared_try", { token, ...strike, result: "preview" })).value.outcome).toEqual(
    outcome,
  );
  expect(
    (await call("shared_try", { token, ...strike, result: "fair" })).value.outcome,
  ).toMatchObject({ status: "refused", ...warning });
});
