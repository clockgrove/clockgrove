// test-tier: 1
// test-seconds: 13
// test-claim: The deploy probe plays and releases a private world and fails on an unset start rule outside the fixture.
// test-reason: Guest MCP, world admission and keeper release require a Worker and PostgreSQL.
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import { adminSql } from "./admin-sql.js";
import { guestWorlds, playground } from "./guest-shared-world.js";
import { guestWorldProbe } from "./guest-world-probe.js";

it("requires private play in any enabled town and verifies disabled entry through the deploy probe", async () => {
  const start = await guestWorlds(onTestFinished);
  const { world, fixture, call } = await start(
    "town",
    true,
    fileURLToPath(new URL("../../../worlds/fixture", import.meta.url)),
  );
  const issuer = { iss: "urn:clockgrove:private-games", aud: "clockgrove-local" };
  const shared = await call("play_join");
  expect([shared.error, shared.value.status, shared.value.error]).toEqual([
    true,
    403,
    "guests-not-shared",
  ]);
  const probe = () => guestWorldProbe(world.origin, { privateGuests: true }, issuer);
  expect(await probe()).toBe("given-up");
  const sql = (query: string) => adminSql(fixture!.environment, query);
  expect(
    await sql("SELECT count(*) FROM clockgrove.usage_events WHERE category='model_call'"),
  ).toBe("0");
  expect(await sql("SELECT clockgrove.expire_idle_worlds(1)")).toBe("1");
  const lighthouse = await start("lighthouse", true);
  const checkTown = () => guestWorldProbe(lighthouse.world.origin, { sharedGuests: true }, issuer);
  expect(await checkTown()).toBe("given-up");
  await adminSql(lighthouse.fixture!.environment, "DELETE FROM clockgrove_birth.world_start_rules");
  await expect(checkTown()).rejects.toThrow("play_start: world-start-rule-unset");
  const town = await start("shared-only", true, undefined, { policy: { privateGuests: false } });
  expect(
    await guestWorldProbe(town.world.origin, { sharedGuests: true, privateGuests: false }, issuer),
  ).toBe("guests-not-shared");
  const closed = await start("closed", false);
  expect(await guestWorldProbe(closed.world.origin, {}, issuer)).toBe("guests-not-shared");
  const plain = await start("plain", false, playground);
  expect(await guestWorldProbe(plain.world.origin, undefined, issuer)).toBe("guests-not-shared");
});
