// test-tier: 1
// test-seconds: 40
// test-claim: The deploy probe plays and releases a private world and distinguishes guest and start rule refusals.
// test-reason: Guest MCP, world admission and keeper release require a Worker and PostgreSQL.
import { expect, it, onTestFinished } from "vitest";
import { adminSql } from "./admin-sql.js";
import { guestWorlds, playground } from "./guest-shared-world.js";
import { guestWorldProbe } from "./guest-world-probe.js";

it("checks private play and both refusals through the deploy probe", async () => {
  const start = await guestWorlds(onTestFinished);
  const { world, fixture } = await start("town", true);
  const issuer = { iss: "urn:clockgrove:private-games", aud: "clockgrove-local" };
  const probe = () => guestWorldProbe(world.origin, true, issuer);
  expect(await probe()).toBe("given-up");
  await adminSql(fixture!.environment, "DELETE FROM clockgrove_birth.world_start_rules");
  expect(await probe()).toBe("world-start-rule-unset");
  const plain = await start("plain", false, playground);
  expect(await guestWorldProbe(plain.world.origin, false, issuer)).toBe("guests-not-shared");
});
