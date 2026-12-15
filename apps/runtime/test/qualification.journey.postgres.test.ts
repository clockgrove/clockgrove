import { expect, it } from "vitest";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

it("restricts the R2 probe to the fixture owner and refuses a corrupted spill before rollback", async () => {
  if (!isNativeWorldOwnerChild()) {
    return runNativeWorldOwnerProcess(
      "apps/runtime/test/qualification.journey.postgres.test.ts",
      "fixture/reference",
    );
  }
  await withNativeWorldOwner(async (owner) => {
    const endpoint = "/v1/runtime/qualification/wave2";
    expect((await owner.request(endpoint, owner.scope)).status).toBe(403);
    await owner.sql(
      "UPDATE clockgrove.world_memberships SET grants = array_append(grants, 'runtime:world-operate') WHERE principal_id = 'principal-runtime'",
    );
    expect((await owner.request(endpoint, owner.scope, "outsider-session-token")).status).toBe(403);
    expect(await owner.request(endpoint, owner.scope)).toEqual({
      status: 200,
      body: { byteLength: 131073, verified: true, corruption: "hash" },
    });
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.artifact_references WHERE artifact_id LIKE 'qualification-wave2-%'",
      ),
    ).toBe("0");
  });
});
