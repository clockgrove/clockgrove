// test-tier: 0
// test-seconds: 1
// test-claim: Structure declarations reject cycles and missing supports.
import { parseStructure } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";

it("refuses a structure whose parts hold themselves up or name a part it lacks", () => {
  const entities = [{ id: "a" }, { id: "b" }] as never;
  const part = (id: string, restsOn: string[]) => ({ id, part: "post", bears: 1, restsOn });
  expect(() =>
    parseStructure([part("a", ["b"]), part("b", ["a"])], "visitorPolicy.structure", { entities }),
  ).toThrow(/holds itself up/u);
  expect(() => parseStructure([part("a", ["c"])], "visitorPolicy.structure", { entities })).toThrow(
    /unknown part/u,
  );
});
