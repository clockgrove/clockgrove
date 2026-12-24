// test-tier: 0
// test-seconds: 0
// test-claim: An ordinary game's holdings parse with their stream, pieces, deal, what others can tell
//   and the acts a piece is needed for, and malformed holdings, unknown pieces, a needed
//   sound and holdings on a cave or expedition are refused
import { expect, it } from "vitest";
import { parseVisitorPolicy } from "../src/index.js";

const hall = { id: "beacon.hall", name: "Hall", description: "An old lighthouse hall.", exits: [] };
const policy = {
  type: "clockgrove.visitor-policy",
  schemaVersion: 1,
  entrySpaceId: hall.id,
  spaces: [hall],
  entities: [],
};
const parse = (holdings: unknown) =>
  parseVisitorPolicy({ ...policy, game: { visitors: { maximum: 3 }, holdings } }).game;
const at = "visitorPolicy.game.holdings";
const refusal = (code: string, path: string, message?: string) =>
  expect.objectContaining({ code, path, ...(message && { message }) });
const pieces = [
  { id: "key", name: "Tower key", description: "A brass key card." },
  { id: "moth", name: "Moth" },
];
const needs = [
  { when: { kind: "moved", spaceId: hall.id }, piece: "key", refusal: "The door wants a key." },
];

it("lets an ordinary game deal pieces from a named stream and say what others can tell", () => {
  const holdings = { stream: "cards", pieces, deal: 1, outside: "count", needs };
  expect(parse(holdings)).toEqual({ visitors: { maximum: 3 }, holdings });
  const plain = { stream: "cards", pieces, deal: 2, outside: "nothing" };
  expect(parse(plain)?.holdings).toEqual(plain);
});

it("refuses malformed holdings, unknown pieces in needs and a refusal of a sound", () => {
  const base = { stream: "cards", pieces, deal: 1, outside: "count" };
  for (const [holdings, error] of [
    [{ ...base, deal: 3 }, refusal("INVALID_POLICY", `${at}.deal`)],
    [{ ...base, deal: 0 }, refusal("INVALID_POLICY", `${at}.deal`)],
    [{ ...base, pieces: [] }, refusal("INVALID_POLICY", `${at}.pieces`)],
    [{ ...base, pieces: [pieces[0], pieces[0]] }, refusal("INVALID_POLICY", `${at}.pieces[1].id`)],
    [{ ...base, outside: "all" }, refusal("INVALID_POLICY", `${at}.outside`)],
    [
      { ...base, needs: [{ ...needs[0], piece: "crown" }] },
      refusal("INVALID_POLICY", `${at}.needs[0].piece`, "unknown game reference"),
    ],
    [
      { ...base, needs: [{ ...needs[0], when: { kind: "sound-stopped", soundId: "hum" } }] },
      refusal("INVALID_POLICY", `${at}.needs[0].when.soundId`),
    ],
    [{ ...base, secret: true }, refusal("UNKNOWN_FIELD", `${at}.secret`)],
  ] as const) {
    expect(() => parse(holdings)).toThrowError(error);
  }
});

it("refuses holdings on a cave or an expedition game", () => {
  for (const kind of ["cave", "expedition"]) {
    expect(() =>
      parseVisitorPolicy({
        ...policy,
        game: { [kind]: {}, holdings: { stream: "cards", pieces, deal: 1, outside: "count" } },
      }),
    ).toThrowError(refusal("UNKNOWN_FIELD", at, "unknown field"));
  }
});
