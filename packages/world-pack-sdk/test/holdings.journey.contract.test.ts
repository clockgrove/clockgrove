// test-tier: 0
// test-seconds: 0
// test-claim: Visitor holdings validate streams, pieces, deal sizes and what others can see.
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
  parseVisitorPolicy({ ...policy, maximumPlayers: 3, holdings: [holdings] }).holdings?.[0];
const at = "visitorPolicy.holdings[0]";
const refusal = (code: string, path: string, message?: string) =>
  expect.objectContaining({ code, path, ...(message && { message }) });
const pieces = [
  { id: "key", name: "Tower key", description: "A brass key card." },
  { id: "moth", name: "Moth" },
];
it("lets a world deal pieces from a named stream and say what others can tell", () => {
  const holdings = { id: "deck", stream: "cards", pieces, deal: 1, outside: "count" };
  expect(parse(holdings)).toEqual(holdings);
  const plain = { id: "deck", stream: "cards", pieces, deal: 2, outside: "nothing" };
  expect(parse(plain)).toEqual(plain);
});

it("refuses malformed holdings and repeated pieces", () => {
  const base = { id: "deck", stream: "cards", pieces, deal: 1, outside: "count" };
  for (const [holdings, error] of [
    [{ ...base, deal: 3 }, refusal("INVALID_POLICY", `${at}.deal`)],
    [{ ...base, deal: 0 }, refusal("INVALID_POLICY", `${at}.deal`)],
    [{ ...base, pieces: [] }, refusal("INVALID_POLICY", `${at}.pieces`)],
    [{ ...base, pieces: [pieces[0], pieces[0]] }, refusal("INVALID_POLICY", `${at}.pieces[1].id`)],
    [{ ...base, outside: "all" }, refusal("INVALID_POLICY", `${at}.outside`)],
    [{ ...base, secret: true }, refusal("UNKNOWN_FIELD", `${at}.secret`)],
  ] as const) {
    expect(() => parse(holdings)).toThrowError(error);
  }
});
