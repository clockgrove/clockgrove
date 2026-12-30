// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: A watching owner stops a recipe and a loose stack joining a held one, but allows division.
import { previewSeedProjection } from "@clockgrove/simulator";
import { decodeResource, parseVisitorPolicy } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  type FixtureSource,
  sha256Hex,
} from "../../../packages/simulator/test/fixtures/lamp-hall.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { comeInAmounts, putResource, visitorFixture } from "./visitor-fixture.js";
import type { DatabaseFixture } from "./world-fixture.js";

const objectId = "beacon.hammer";

async function configure(source: FixtureSource) {
  await comeInAmounts(source, { hammer: ["log", 20], "axe-01": ["board", 12] }, [
    {
      id: "saw",
      name: "Saw boards",
      uses: [{ kind: "log", quantity: 1 }],
      makes: { kind: "board", quantity: 2 },
    },
  ]);
  const map = "policies/visitors.json";
  const visitors = parseVisitorPolicy(decodeResource(source.resources[map]!, map));
  await putResource(source, "policies", map, {
    ...visitors,
    livingOnly: true,
    entities: visitors.entities.map((item) => {
      if (item.id === "beacon.desk") return { ...item, toolUses: ["consume"] };
      if (item.id === objectId)
        return { ...item, targetUses: ["consume"], visitorUses: ["consume"] };
      return item;
    }),
  });
  const path = "policies/behavior.json";
  const behavior = decodeResource(source.resources[path]!, path) as {
    policy: { ownership: object };
  };
  behavior.policy.ownership = {
    schemaVersion: 1,
    open: ["beacon.hall"],
    belongings: [{ objectId, owner: { kind: "character", objectId: "beacon.master" } }],
  };
  await putResource(source, "policies", path, behavior);
  const deeds = "policies/deeds.json";
  source.manifest.policies.push({ id: "beacon.deeds", path: deeds, version: 1 });
  await putResource(source, "policies", deeds, {
    type: "clockgrove.deed-policy",
    schemaVersion: 1,
    encounters: ["guard"],
  });
  const seed = await previewSeedProjection(source, { sha256: sha256Hex });
  if (!seed.ok) throw new Error(JSON.stringify(seed.error));
  source.manifest.expectedSeedProjectionHash = seed.value.actual;
}

it("guards amounts used up or taken into the visitor's hands", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { submit, identity, sql } = await visitorFixture(
      fixture,
      "sight",
      undefined,
      true,
      configure,
    );
    const change = (key: string, action: object) =>
      submit(key, { action }, null, identity, "visitor.commons");
    const guarded = async (key: string, action: object) => {
      const result = await change(key, action);
      expect(result.value).toEqual({
        status: "refused",
        refusal: {
          code: "guarded",
          reason: "The owner is here and guarding their belongings.",
          path: "payload",
        },
      });
      expect(result.events).toEqual([]);
    };
    await submit("join");
    expect((await submit("first", { kind: "pickup", objectId }, 0n)).value).toMatchObject({
      status: "committed",
    });
    await guarded("make", { kind: "amount-make", recipeId: "saw", times: 1 });
    const part = await change("divide", { kind: "amount-divide", objectId, quantity: 4 });
    expect(part.value).toMatchObject({ status: "committed", made: expect.any(String) });
    const withObjectId = (part.value as unknown as { made: string }).made;
    const revision = BigInt(await sql("SELECT revision FROM clockgrove.partition_states"));
    expect((await submit("drop", { kind: "drop", objectId }, revision)).value).toMatchObject({
      status: "committed",
    });
    const consume = await submit(
      "consume",
      { use: "consume", toolId: "beacon.desk", targetId: objectId },
      revision + 1n,
      identity,
      "visitor.use",
    );
    expect(consume.value).toMatchObject({ status: "refused", refusal: { code: "guarded" } });
    expect(consume.events).toEqual([]);
    await guarded("combine", { kind: "amount-join", objectId, withObjectId });
  });
});
