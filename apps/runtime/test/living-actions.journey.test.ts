// test-tier: 0
// test-seconds: 2
// test-claim: The golden saver accounts for each declared act field and refuses unsafe steps.
import { expect, it } from "vitest";
import "../src/guest-tools/index.js";
import { playedActs } from "../src/guest-tools/played-acts.js";

const { goldenSteps } = await import(
  new URL("../../../packages/world-toolchain/src/golden.mjs", import.meta.url).href
);
const { project, visitorOf, bind } = await import(
  new URL("../../../packages/world-toolchain/src/living-record.mjs", import.meta.url).href
);

it("accounts for every field registered for play_act", () => {
  expect(playedActs.has("game-hint")).toBe(true);
  const visitor = visitorOf({
    personaId: "self",
    look: { holding: { pieces: [{ id: "card", name: "Ace" }] } },
    playing: [{ id: "initial", game: { id: "race" } }],
  });

  for (const [kind, { properties }] of playedActs) {
    // Include verbs with no parameters as well as each required and optional field.
    const projected = project({ action: { kind } }, visitor, [visitor], 1);
    expect(projected.kind).toBe(kind === "go" ? "move" : kind);
    for (const field of Object.keys(properties)) {
      if (["token", "ticket"].includes(field)) continue;
      const value =
        field === "gameId"
          ? "initial"
          : field === "pieceId"
            ? "card"
            : field === "pieceIds"
              ? ["card"]
              : "self";
      let action;
      try {
        action = project({ action: { kind, [field]: value } }, visitor, [visitor], 1);
      } catch (error) {
        expect(String(error), kind).toContain("field " + field);
        continue;
      }
      if (["text", "words"].includes(field)) {
        expect(action[field]).toBeUndefined();
      } else if (
        ["name", "description", "returnExit"].includes(field) ||
        (kind === "build" && field === "exit")
      ) {
        expect(action[field]).toBeTruthy();
        expect(action[field]).not.toBe(value);
      } else {
        const fresh = visitorOf({
          personaId: "self",
          look: { holding: { pieces: [{ id: "fresh", name: "Ace" }] } },
        });
        const replay = bind(
          action,
          fresh,
          [fresh],
          [{ id: "new", game: { id: "race" } }],
          new Map(),
        );
        expect(replay[field], kind + "." + field).toEqual(
          field === "gameId"
            ? "new"
            : field === "pieceId"
              ? "fresh"
              : field === "pieceIds"
                ? ["fresh"]
                : value,
        );
      }
    }
  }
});

it("names unsafe steps, keeps built exits separate and seats a last observer", () => {
  const look = {
    place: { id: "room", name: "Hall" },
    things: ["a", "b"].map((id) => ({ id, name: "twin" })),
  };
  const save = (...actions: object[]) =>
    goldenSteps({
      calls: [
        { name: "play_start", answer: { token: "first", look } },
        ...actions.map((action) => ({
          name: "play_act",
          input: { token: "first", action },
          answer: { look, outcome: { status: "committed" } },
        })),
        { name: "play_join", answer: { token: "last", look } },
        {
          name: "play_games",
          input: { token: "last" },
          answer: {
            ended: [{ id: "one", game: { id: "race" }, players: [{ you: true, result: "win" }] }],
          },
        },
      ],
    });
  expect(() => save({ kind: "examine", target: "a" })).toThrow(/Step 1 .*examine.*target/u);
  expect(() => save({ kind: "wait" }, { kind: "bring", item: "photo" })).toThrow(
    /Step 2 .*bring.*item/u,
  );
  expect(() =>
    save({ kind: "game-orders", orders: [{ type: "visitor.move", payload: { future: 1 } }] }),
  ).toThrow(/game-orders.*future/u);
  const build = (exit: string) => ({
    kind: "build",
    exit,
    returnExit: "home",
    name: "Mine",
    description: "Private",
  });
  const steps = save(
    build("left"),
    build("right"),
    { kind: "go", exit: "left" },
    { kind: "go", exit: "home" },
    { kind: "go", exit: "right" },
  );
  expect(steps[0].action.exit).not.toBe(steps[1].action.exit);
  expect(steps[2].action.exit).toBe(steps[0].action.exit);
  expect(steps[3].action.exit).toBe(steps[0].action.returnExit);
  expect(steps[4]).toMatchObject({
    afterJoin: 2,
    observer: 2,
    action: { exit: steps[1].action.exit },
  });
  expect(JSON.stringify(steps)).not.toMatch(/Private|Mine|left|right|home/u);
});

it("finds the same offer, vote and sealed order with fresh ids", () => {
  const view = (id: string) =>
    visitorOf({
      personaId: "me",
      playing: [{ id, game: { id: "game" } }],
      plot: {
        offers: [
          {
            id,
            from: { id: "me" },
            to: { name: "Keeper" },
            give: { kind: "food", quantity: 2 },
            want: { name: "Key" },
          },
        ],
      },
      look: { proposals: [{ id, settingId: "hours", optionId: "day" }] },
    });
  const old = view("old");
  const fresh = view("fresh");
  const orders = [{ type: "visitor.move", payload: { exit: "north" } }];
  for (const [kind, field] of [
    ["trade-accept", "tradeId"],
    ["vote", "proposalId"],
    ["game-orders", "gameId"],
  ] as const) {
    const action = {
      kind,
      [field]: "old",
      ...(kind === "game-orders" && { orders, round: 1 }),
      ...(kind === "vote" && { choice: "yes" }),
    };
    const step = project({ action }, old, [old], 1);
    expect(JSON.stringify(step)).not.toContain("old");
    expect(bind(step, fresh, [fresh], [{ id: "fresh", game: { id: "game" } }], new Map())).toEqual({
      ...action,
      [field]: "fresh",
    });
  }
});
