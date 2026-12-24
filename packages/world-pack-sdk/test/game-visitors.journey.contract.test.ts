import { expect, it } from "vitest";
import { PRIVATE_GAME_VISITORS_CEILING, parseVisitorPolicy } from "../src/index.js";

const hall = { id: "beacon.hall", name: "Hall", description: "An old lighthouse hall.", exits: [] };
const policy = {
  type: "clockgrove.visitor-policy",
  schemaVersion: 1,
  entrySpaceId: hall.id,
  spaces: [hall],
  entities: [],
};
const points = [{ id: "arrival", when: { kind: "moved", spaceId: hall.id } }];
const parse = (game: unknown) => parseVisitorPolicy({ ...policy, game }).game;
const refusal = (code: string, path: string, message?: string) =>
  expect.objectContaining({ code, path, ...(message && { message }) });

it("lets an ordinary game declare up to the engine's ceiling of visitors", () => {
  expect(PRIVATE_GAME_VISITORS_CEILING).toBe(8);
  expect(parse({ points })).toEqual({ points });
  expect(parse({ points })).not.toHaveProperty("visitors");
  expect(parse({ points, visitors: { maximum: 3 } })).toEqual({ points, visitors: { maximum: 3 } });
  expect(parse({ visitors: { maximum: 8 } })).toEqual({ visitors: { maximum: 8 } });
});

it("refuses a visitor maximum that is above the ceiling, not a positive integer or malformed", () => {
  const at = "visitorPolicy.game.visitors";
  for (const [visitors, error] of [
    [{ maximum: 9 }, refusal("INVALID_POLICY", `${at}.maximum`, "expected at most 8 visitors")],
    [{ maximum: 0 }, refusal("INVALID_POLICY", `${at}.maximum`, "expected a positive integer")],
    [{ maximum: 1.5 }, refusal("INVALID_POLICY", `${at}.maximum`)],
    [{}, refusal("MISSING_FIELD", `${at}.maximum`)],
    [{ maximum: 2, minimum: 1 }, refusal("UNKNOWN_FIELD", `${at}.minimum`)],
    [3, refusal("INVALID_POLICY", at, "expected a record")],
  ] as const) {
    expect(() => parse({ points, visitors })).toThrowError(error);
  }
});

it("refuses visitors on an expedition game and takes them on a cave", () => {
  const visitors = { maximum: 2 };
  expect(() => parse({ expedition: {}, visitors })).toThrowError(
    refusal("UNKNOWN_FIELD", "visitorPolicy.game.visitors", "unknown field"),
  );
  // The empty cave itself is refused, not the visitors beside it.
  expect(() => parse({ cave: {}, visitors })).toThrowError(
    expect.objectContaining({ path: expect.stringMatching(/^visitorPolicy\.game\.cave/u) }),
  );
});
