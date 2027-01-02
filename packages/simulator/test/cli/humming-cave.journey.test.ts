import { it } from "vitest";
import { checkMaterial, humming } from "./living-search.js";

it("keeps the humming cave win when the stone has a material", async () => {
  await checkMaterial(humming, "humming", 10);
});
