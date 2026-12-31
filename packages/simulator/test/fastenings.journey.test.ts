import { parseVisitorPolicy, WorldPackError } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { lighthouseSource } from "./fixtures/winnability.js";

const blueDoor = {
  id: "beacon.blue-door",
  kind: "lock",
  on: { spaceId: "beacon.hall", exit: "north" },
  keyId: "beacon.hammer",
  withstands: 60,
};
// Barred from the lantern room: from the gallery only force gets past.
const hatch = {
  id: "beacon.hatch",
  kind: "bar",
  on: { spaceId: "beacon.tower", exit: "down" },
  withstands: 30,
};
const chairChain = {
  id: "beacon.chair-chain",
  kind: "chain",
  on: { entityId: "beacon.chair" },
  to: "beacon.desk",
  keyId: "beacon.hammer",
  withstands: 50,
};
it("rejects invalid fastenings and checks both sides of a door", async () => {
  const parseVisitorPolicyFixture = await policyOf();
  const parse = (fastenings: object[]) => () =>
    parseVisitorPolicy({
      ...parseVisitorPolicyFixture,
      game: { fastenings },
    });
  const invalid = (fastening: object, path: string) => {
    expect(parse([fastening])).toThrow(
      expect.objectContaining({ path: expect.stringContaining(path) }),
    );
  };
  const { to: _to, ...loose } = chairChain;
  invalid(loose, "fastenings[0].to");
  invalid({ ...blueDoor, kind: "rope" }, "fastenings[0].kind");
  invalid({ ...blueDoor, withstands: 0 }, "fastenings[0].withstands");
  invalid({ ...blueDoor, on: { spaceId: "beacon.hall", exit: "west" } }, "fastenings[0].on");
  // One door, two sides: its return exit is the same door.
  expect(parse([blueDoor])).not.toThrow();
  expect(
    parse([
      blueDoor,
      { ...hatch, id: "beacon.other", on: { spaceId: "beacon.gallery", exit: "south" } },
    ]),
  ).toThrow(WorldPackError);
});

async function policyOf() {
  let seen: unknown;
  await lighthouseSource((policy) => {
    seen = policy;
    return policy;
  });
  return seen as Record<string, unknown>;
}
