import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { expedition, search } from "./living-search.js";

it("requires the last move of the two-player expedition", async () => {
  const steps = JSON.parse(await readFile(join(expedition, "walkthrough-two.json"), "utf8"));
  const replay = (route: unknown[]) => search(expedition, ["--steps", JSON.stringify(route)]);
  expect(await replay(steps)).toMatchObject({
    status: "ok",
    result: { ending: "home", steps: 17 },
  });
  expect(await replay(steps.slice(0, -1))).toMatchObject({
    status: "failed",
    refusal: { code: "NOT_WON" },
    result: { ending: null, steps: 16 },
  });
});
