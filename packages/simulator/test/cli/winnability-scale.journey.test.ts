import { expect, it } from "vitest";
import { expedition, search } from "./living-search.js";

it("counts the starting position against the thirteen-act expedition search budget", async () => {
  const check = (limit: string) =>
    search(expedition, ["--game", "retrieval", "--search", "shortest", "--max-positions", limit]);
  expect(await check("13")).toMatchObject({
    status: "failed",
    refusal: { code: "INCOMPLETE" },
    result: { complete: false, positions: 13 },
  });
  expect(await check("14")).toMatchObject({
    status: "ok",
    result: { complete: true, positions: 14, shortest: 13 },
  });
});
