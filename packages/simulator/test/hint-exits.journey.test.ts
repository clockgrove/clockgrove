import { expect, it } from "vitest";
import { loadExpedition } from "./fixtures/expedition.js";

it("withholds unseen exit names from authored hints, fallback text and the journal", async () => {
  const { bind, issuer, policy } = await loadExpedition();
  const nudge = "Listen by the north exit.";
  const start = (dark: boolean) =>
    bind({
      ...policy,
      spaces: policy.spaces.map((room) => ({
        ...room,
        dark,
        exits: room.exits.map((exit) => ({
          ...exit,
          name: exit.name === "mouth" ? "north" : exit.name === "seep" ? "spiral" : exit.name,
        })),
      })),
      game: {
        points: [{ id: "hear", when: { kind: "sensed", sense: "listen" } }],
        hints: {
          policy: "authored",
          unseen: "Try the spiral exit.",
          points: [{ point: "hear", nudge, pointer: "Take spiral.", answer: "Listen." }],
        },
      },
    }).start(issuer);
  const hidden = "Something you haven't found yet would help.";
  const game = start(true);
  expect(game.hint()).toEqual({ hint: { level: "nudge", text: hidden, cost: 0 } });
  expect(game.snapshot().journal.at(-1)).toEqual({
    kind: "hint",
    cause: 2,
    level: "nudge",
    text: hidden,
    cost: 0,
  });
  const lit = start(false);
  expect(lit.hint()).toEqual({ hint: { level: "nudge", text: nudge, cost: 0 } });
  expect(lit.hint()).toEqual({ hint: { level: "pointer", text: hidden, cost: 0 } });
});
