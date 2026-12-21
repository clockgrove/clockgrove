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

it("lets a recorded judgement show an authored hint the name screen would withhold", async () => {
  const { bind, issuer, policy } = await loadExpedition();
  const lantern = "Pick up the lantern.";
  const unseen = "Explore further.";
  const world = (
    nudge: string,
    pointer = nudge,
    hints: "authored" | "walkthrough" = "authored",
    { exit = "up", cost }: { exit?: string; cost?: number } = {},
  ) =>
    bind({
      ...policy,
      spaces: policy.spaces.map((room) => ({
        ...room,
        exits: room.exits.map((path) => ({
          ...path,
          name: path.name === "seep" ? exit : path.name,
        })),
      })),
      game: {
        points: [{ id: "hear", when: { kind: "sensed", sense: "listen" } }],
        hints:
          hints === "authored"
            ? {
                policy: "authored",
                unseen,
                ...(cost !== undefined && { cost }),
                points: [{ point: "hear", nudge, pointer, answer: "Listen." }],
              }
            : { policy: "walkthrough", unseen },
      },
    });

  const screened = world(lantern).start(issuer);
  const screen = screened.hintScreen?.();
  expect(screen).toEqual({
    key: "971d1d4bd8dad477ea8fe97bfae326f91a5a143727c1ed4547e5c468f7ac6cbc",
    text: lantern,
    seen: ["hut", "lantern", "mouth"],
    unseen: ["gallery", "ledge", "seep", "stairs", "stone", "up"],
  });
  const key = screen!.key;
  expect(screened.hint()).toEqual({ hint: { level: "nudge", text: unseen, cost: 0 } });
  expect(screened.snapshot().journal.at(-2)).toEqual({ kind: "hint-request" });

  const bound = world(lantern);
  const game = bound.start(issuer);
  expect(game.hint({ key, reveals: false })).toEqual({
    hint: { level: "nudge", text: lantern, cost: 0 },
  });
  expect(game.snapshot().journal.at(-2)).toEqual({
    kind: "hint-request",
    screen: { key, reveals: false },
  });
  expect(game.hintScreen?.()).toBeUndefined();
  expect(game.hint()).toEqual({ hint: { level: "pointer", text: lantern, cost: 0 } });
  expect(game.snapshot().journal.at(-2)).toEqual({ kind: "hint-request" });
  const { journal } = game.snapshot();
  const resumed = bound.resume(issuer, journal);
  expect(resumed.snapshot().journal).toEqual(journal);
  expect(bound.replay(journal).journal).toEqual(journal);
  expect(resumed.undo().look).toEqual(game.read().look);
  expect(resumed.startOver().look).toEqual(game.read().look);
  expect(resumed.hintScreen?.()).toBeUndefined();
  expect(resumed.hint()).toEqual({ hint: { level: "nudge", text: lantern, cost: 0 } });

  const above = "Look behind the painting in the room above the hall.";
  const pointing = world(above).start(issuer);
  const question = pointing.hintScreen?.();
  expect(question?.text).toBe(above);
  expect(pointing.hint({ key: question!.key, reveals: true })).toEqual({
    hint: { level: "nudge", text: unseen, cost: 0 },
  });
  expect(pointing.snapshot().journal.at(-2)).toEqual({
    kind: "hint-request",
    screen: { key: question!.key, reveals: true },
  });

  const plain = world("Hut mouth.").start(issuer);
  expect(plain.hintScreen?.()).toBeUndefined();
  expect(plain.hint()).toEqual({ hint: { level: "nudge", text: "Hut mouth.", cost: 0 } });
  expect(world(lantern, lantern, "walkthrough").start(issuer).hintScreen?.()).toBeUndefined();

  // Seen words that spell an unseen exit make no call, and the name screen withholds them.
  const spelled = world("Hut mouth.", "Hut mouth.", "authored", { exit: "hut mouth" });
  const spelling = spelled.start(issuer);
  expect(spelling.hintScreen?.()).toBeUndefined();
  expect(spelling.hint()).toEqual({ hint: { level: "nudge", text: unseen, cost: 0 } });

  // A hint the score range refuses is never put to a decision.
  const max = Number.MAX_SAFE_INTEGER;
  const costly = world(lantern, above, "authored", { cost: max }).start(issuer);
  const first = costly.hintScreen?.();
  expect(costly.hint({ key: first!.key, reveals: false })).toEqual({
    hint: { level: "nudge", text: lantern, cost: max },
  });
  expect(costly.hintScreen?.()).toBeUndefined();
  expect(costly.hint()).toEqual({
    refusal: { code: "no-hint", reason: "The hint cost exceeds the score range." },
  });
});
