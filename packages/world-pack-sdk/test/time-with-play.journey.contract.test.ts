// test-tier: 0
// test-seconds: 0
// test-claim: A pack's act lengths and rousing events parse as documented, and a malformed one is refused at its field.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parseVisitorPolicy } from "../src/index.js";

const policy = (extra: object) => ({
  type: "clockgrove.visitor-policy",
  schemaVersion: 1,
  entrySpaceId: "pier.hall",
  spaces: [{ id: "pier.hall", name: "Hall", description: "A draughty pier hall.", exits: [] }],
  entities: [],
  ...extra,
});

it("parses the documented declaration exactly", () => {
  const doc = readFileSync(new URL("../docs/visitor-policy/time.md", import.meta.url), "utf8");
  const [, fence] = /```json\n([^`]*"actLengths"[^`]*)```/u.exec(doc) ?? [];
  expect(parseVisitorPolicy(policy(JSON.parse(fence ?? "null")))).toMatchObject({
    actLengths: { "plot-water": 120000, move: 30000 },
    rousing: [
      { event: "weather.changed", text: "Rain wakes you.", when: { rainIntensity: 10000 } },
    ],
  });
});

const mark = { event: "weather.changed", text: "Rain." };
it.each([
  [{ actLengths: { move: -1 } }, "actLengths.move"],
  [{ actLengths: { move: 86_400_001 } }, "actLengths.move"],
  [{ actLengths: { move: 0.5 } }, "actLengths.move"],
  [{ actLengths: [] }, "actLengths"],
  [{ rousing: [{ ...mark, text: "" }] }, "rousing[0].text"],
  [{ rousing: [{ ...mark, when: { rainIntensity: [1] } }] }, "rousing[0].when.rainIntensity"],
  [{ rousing: Array(65).fill(mark) }, "rousing"],
])("refuses %j", (extra, path) => {
  expect(() => parseVisitorPolicy(policy(extra))).toThrow(
    expect.objectContaining({ code: "INVALID_POLICY", path: `visitorPolicy.${path}` }),
  );
});
