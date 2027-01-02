// test-tier: 0
// test-seconds: 0.1
// test-claim: Every structured-output schema the runtime sends names a type in each subschema and
//   closes each object

import { z } from "@clockgrove/model-gateway";
import { expect, it } from "vitest";
import { openSchemaPaths, STRUCTURED_OUTPUTS } from "./structured-outputs.js";

it("sends only structured-output schemas whose every subschema names a type and every object is closed", () => {
  const open = Object.entries(STRUCTURED_OUTPUTS).flatMap(([name, schema]) =>
    openSchemaPaths(z.toJSONSchema(schema)).map((path) => `${name}: ${path}`),
  );
  expect(open).toEqual([]);
  // The rule catches the shapes the provider refuses: an untyped value, an open object, `oneOf`.
  expect(openSchemaPaths(z.toJSONSchema(z.object({ input: z.unknown() })))).toEqual(["$.input"]);
  expect(openSchemaPaths(z.toJSONSchema(z.object({}).loose()))).toEqual(["$"]);
  const either = z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("a") }),
    z.strictObject({ kind: z.literal("b") }),
  ]);
  expect(openSchemaPaths(z.toJSONSchema(either))).toEqual(["$"]);
});
