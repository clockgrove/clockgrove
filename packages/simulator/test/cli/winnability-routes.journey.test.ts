import { expect, it } from "vitest";
import { humming, search } from "./living-search.js";

it("reports proof, failure and usage with exactly one matching envelope", async () => {
  expect(await search(humming, ["--game", "humming", "--search", "shortest"])).toMatchObject({
    status: "ok",
    exitCode: 0,
    result: { reached: ["home"] },
  });
  expect(await search(humming, ["--max-positions", "1"], true)).toMatchObject({
    status: "failed",
    exitCode: 1,
    refusal: { code: "INCOMPLETE" },
  });
  expect(await search(humming, ["--max-positions", "0"])).toMatchObject({
    status: "usage",
    exitCode: 2,
    refusal: { code: "MALFORMED_VALUE" },
  });
});
