import { it } from "vitest";
import { checkMaterial, expedition } from "./living-search.js";

it("keeps the expedition win when the stone has a material", async () => {
  await checkMaterial(expedition, "retrieval", 13);
});
