/**
 * The recorded holdings playtest "shows, passes and plays one piece": what its pack declares, who sits
 * down, and what Ada does. The private game's test and the living world's both play it from here, so
 * neither has its inputs edited.
 */
export const PLANTED = "PLANTED-HOLDING-9Z";
export const pieces = [
  { id: "planted", name: PLANTED, description: "PLANTED-DESCRIPTION-9Z" },
  { id: "moth", name: "Moth" },
  { id: "lamp", name: "Lamp", description: "A small brass lamp card." },
  { id: "tide", name: "Tide" },
  { id: "gull", name: "Gull" },
  { id: "rope", name: "Rope" },
];

export const playtest = {
  holdings: { pieces, deal: 2, outside: "count" },
  seats: ["Ada", "Bo", "Cal"],
  /** Ada's acts, by the ids of the two pieces dealt first and of Bo. */
  acts: ([first, second]: readonly [string, string], bo: string) =>
    [
      { kind: "show", pieceId: first, personId: bo },
      { kind: "pass", pieceId: second, personId: bo },
      { kind: "play", pieceId: first },
    ] as const,
  /** What the others then perceive, by the names of the people and the pieces. */
  told: ([first, second]: readonly [string, string], ada: string, bo: string) => ({
    bo: [`${ada} showed you the ${first}.`, `${ada} passed you the ${second}.`],
    cal: [`${ada} showed ${bo} something hidden.`, `${ada} passed ${bo} something hidden.`],
    all: `${ada} played the ${first}.`,
  }),
  refusal: { code: "not-held", reason: "You hold no such piece." },
} as const;
