// test-tier: 0
// test-seconds: 0.1
// test-claim: Visitor policies reject singular games, check required pieces, resolve score and order defaults and locate conflicting ranks, hints and endings.
import { expect, it } from "vitest";
import { parseVisitorPolicy } from "../src/index.js";

const when = { is: "player-in", space: "hall" };
const point = { id: "home", when };
const score = { name: "Visits", points: [point] };
const ending = { id: "done", name: "Done", says: "Welcome.", how: "Go home.", when, result: "win" };
function read(change: object, policy: object = {}) {
  return parseVisitorPolicy({
    type: "clockgrove.visitor-policy",
    schemaVersion: 1,
    entrySpaceId: "hall",
    spaces: [{ id: "hall", name: "Hall", description: "Home.", exits: [] }],
    entities: [{ id: "bell", name: "Bell", description: "Brass." }],
    ...policy,
    games: [
      {
        id: "visit",
        name: "Visit",
        about: "Visit home.",
        start: { on: "players" },
        players: { min: 1, max: 2 },
        score,
        endings: [ending],
        ...change,
      },
    ],
  }).games![0]!;
}

it("refuses a singular game even alongside a valid games list", () => {
  expect(() => read({}, { game: {} })).toThrowError(
    expect.objectContaining({
      code: "INVALID_POLICY",
      path: "visitorPolicy.game",
      message: "Replace game with games[].endings for wins and games[].score.points for points.",
    }),
  );
});

it("checks that an act can require a piece from the player's hand", () => {
  const pieces = [{ id: "key", name: "Tower key" }];
  const holdings = [{ id: "deck", stream: "cards", pieces, deal: 1, outside: "count" }];
  const need = {
    when: { kind: "moved", spaceId: "hall" },
    piece: "key",
    refusal: "The door wants a key.",
  };
  const spaces = [
    { id: "hall", name: "Hall", description: "Home.", exits: [] },
    { id: "loft", name: "Loft", description: "Above.", exits: [{ name: "down", to: "hall" }] },
  ];
  const check = (change: object) => read({ needs: [{ ...need, ...change }] }, { holdings, spaces });
  expect(check({}).needs).toEqual([need]);
  for (const [change, field] of [
    [{ piece: "crown" }, "piece"],
    [{ when: { kind: "sound-stopped", soundId: "hum" } }, "when.kind"],
  ] as const)
    expect(() => check(change)).toThrowError(
      expect.objectContaining({
        code: "INVALID_POLICY",
        path: `visitorPolicy.games[0].needs[0].${field}`,
      }),
    );
});

it("reports score conflicts before sorting ranks or resolving endings", () => {
  const rank = { score: 1, title: "Guest" };
  const hint = { point: "home", nudge: "Near", pointer: "Here", answer: "Hall" };
  const outcome = { happens: true, words: "You entered." };
  const tests = [
    {
      id: "step",
      act: { kind: "moved", spaceId: "hall" },
      does: "Step",
      good: outcome,
      fair: outcome,
      poor: outcome,
    },
  ];
  const claimed = { ...point, when: { is: "tried", test: "step", result: "good" } };
  for (const [input, field] of [
    [{ score: { name: "Empty", ranks: [rank] } }, "score.ranks[0].score"],
    [{ score: { ...score, points: [point, point] } }, "score.points[1].id"],
    [{ score: { ...score, ranks: [rank, rank] } }, "score.ranks[1].score"],
    [{ score: { ...score, ranks: [rank, { ...rank, score: 2 }] } }, "score.ranks[1].score"],
    [{ score: { ...score, maximum: 0, ranks: [rank] } }, "score.ranks[0].score"],
    [{ score: { ...score, maximum: 5, ranks: [{ ...rank, score: 4 }] } }, "score.ranks[0].score"],
    [{ tests, score: { ...score, points: [claimed], ranks: [rank] } }, "score.ranks[0].score"],
    [{ hints: [hint, hint] }, "hints[1].point"],
    [{ hints: [{ ...hint, point: "lost" }] }, "hints[0].point"],
    [
      {
        endings: [
          { ...ending, points: 2, when: { is: "all", of: [when, { is: "score", atLeast: 2 }] } },
        ],
      },
      "endings[0].when.of[1].atLeast",
    ],
    [
      {
        tests,
        score: { ...score, points: [claimed] },
        endings: [{ ...ending, when: { is: "score", atLeast: 1 } }],
      },
      "endings[0].when.atLeast",
    ],
  ] as const)
    expect(() => read(input)).toThrow(
      expect.objectContaining({ code: "INVALID_POLICY", path: "visitorPolicy.games[0]." + field }),
    );
  expect(read({ tests, score: { ...score, points: [claimed] } }).score?.points[0]?.when).toEqual(
    claimed.when,
  );
});

it("applies game defaults for points, maximum, orders and missed deadlines", () => {
  const phase = {
    id: "night",
    rule: "sealed",
    orders: { most: 1, kinds: ["take"] },
    lengthMs: 1000,
    deadlineMs: 2000,
    advance: false,
    conflicts: "none",
  };
  const game = read({
    score: { ...score, points: [point, { ...point, id: "bell", worth: 3 }] },
    turns: { pieces: ["bell"], acts: ["take"], leaveOnExit: false, phases: [phase] },
  });
  expect(game.score).toEqual({
    name: "Visits",
    maximum: 4,
    points: [
      { ...point, worth: 1 },
      { ...point, id: "bell", worth: 3 },
    ],
  });
  expect(game.turns?.phases).toEqual([{ ...phase, from: "everyone", missing: "hold" }]);
  expect(
    read({
      endings: [{ ...ending, points: 2 }],
      score: { ...score, ranks: [{ score: 3, title: "Host" }] },
    }).score?.maximum,
  ).toBe(3);
});

it("keeps negation through nested score conditions and checks double negatives", () => {
  const threshold = { is: "score", atLeast: 2 };
  const below = { is: "not", of: { is: "any", of: [threshold, when] } };
  const timeout = { is: "all", of: [{ is: "elapsed", ms: 1000 }, below] };
  expect(read({ endings: [{ ...ending, when: timeout }] }).endings[0]?.when).toEqual(timeout);
  const either = { is: "any", of: [threshold, { is: "elapsed", ms: 1000 }] };
  const double = { is: "not", of: below };
  for (const alternative of [either, double])
    expect(read({ endings: [{ ...ending, when: alternative }] }).endings[0]?.when).toEqual(
      alternative,
    );
  const impossible = { is: "any", of: [threshold, { ...threshold, atLeast: 3 }] };
  expect(() => read({ endings: [{ ...ending, when: impossible }] })).toThrow(
    /when\.of\[0\]\.atLeast:.*\n.*when\.of\[1\]\.atLeast:/,
  );
  const required = { is: "not", of: { ...below, of: { is: "all", of: [threshold, when] } } };
  expect(() => read({ endings: [{ ...ending, when: required }] })).toThrow(
    expect.objectContaining({ path: "visitorPolicy.games[0].endings[0].when.of.of.of[0].atLeast" }),
  );
});
