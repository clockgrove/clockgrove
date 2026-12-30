// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 12
// test-claim: Private worlds without any deck start with fresh draws, even for the same keeper.
import { birthRandomState } from "@clockgrove/application";
import { decodeOpaqueId, decodePrivacyCeiling, PRIVACY_CATEGORIES } from "@clockgrove/contracts";
import { drawNamedRandomStream, restoreNamedRandomState } from "@clockgrove/kernel";
import { PostgreSqlWorldProvisioningStore } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("gives a pack without holdings fresh weather draws", async ({ onTestFinished }) => {
  const { call, fixture, world } = await (await guestWorlds(onTestFinished))("weather", true);
  const store = new PostgreSqlWorldProvisioningStore(fixture!.runtime);
  const authorization = {
    tenantId: decodeOpaqueId(world.scope.tenantId, "TenantId"),
    principalId: decodeOpaqueId(world.owner.principalId, "PrincipalId"),
    privacyCeiling: decodePrivacyCeiling({
      version: 1,
      allowedCategories: [...PRIVACY_CATEGORIES],
    }),
  };
  const { token } = (await call("start_world", { key: "rain" })).value;
  const forecast = async (key: string) => {
    const started = await call("start_world", { token, key });
    expect(started.error).toBe(false);
    const { worldId, timelineId } = started.value.world;
    const { birth } = await store.readBirth({ authorization, worldId, timelineId });
    let streams = restoreNamedRandomState(birthRandomState(birth));
    return Array.from({ length: 4 }, () => {
      const { draw, randomState } = drawNamedRandomStream(streams, "weather");
      streams = randomState;
      return draw.rawValue;
    });
  };
  const first = await forecast("rain");
  expect(await forecast("rain")).toEqual(first);
  expect(await forecast("sun")).not.toEqual(first);
});
