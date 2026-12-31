// test-tier: 1
// test-seconds: 12
// test-reason: Uses a real installed school shop and the guest protocol against PostgreSQL.
// test-claim: A pupil sees their terms and reason, pays that price, and later stories omit the private amount.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_RELATIONSHIP_POLICY_RESOURCE } from "@clockgrove/kernel";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { serving } from "./wickerfold-world.js";

it("charges the pupil the school shop's quoted amount", { timeout: 300_000 }, async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(path.join(tmpdir(), "school-shop-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const worker = bundleLocalWorker(directory);
  const pack = path.join(directory, "school");
  await cp(path.resolve(import.meta.dirname, "../../../worlds/tallowmere"), pack, {
    recursive: true,
  });
  const file = path.join(pack, "resources/policies/behavior.json");
  const behavior = decodeResource(await readFile(file), file) as any;
  const { shops, amounts } = behavior.policy;
  Object.assign(amounts.kinds[1], { one: "workbook", many: "workbooks" });
  shops.playerOffers[2].name = "Locker rent";
  shops.trustTerms = [
    { from: 0, refuse: true },
    { from: 6500, price: 2, rent: -1 },
  ];
  await writeFile(file, encodeResource(behavior));
  const manifestFile = path.join(pack, "manifest.json");
  const manifest = decodeResource(await readFile(manifestFile), manifestFile) as any;
  const rules = "policies/relationships.json";
  manifest.policies.push({ id: "school.trust", path: rules, version: 1 });
  await writeFile(
    path.join(pack, "resources", rules),
    encodeResource({ ...DEFAULT_RELATIONSHIP_POLICY_RESOURCE, strangerTrust: 7000 }),
  );
  await writeFile(manifestFile, encodeResource(manifest));
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    await serving(
      fixture,
      worker,
      pack,
      path.join(directory, "games"),
    )("provision", async (_, call) => {
      const { token } = (await call("play_join")).value;
      await call("go", { token, exit: "yard" });
      const purseId = "tallowmere.purse",
        goodsId = "tallowmere.hamper";
      for (const thingId of [purseId, goodsId])
        await call("carry", { token, act: "pickup", thingId });
      const { look, may } = (await call("play_look", { token })).value;
      const { stockId, stockTag, unitPrice, speakers } = look.quotes[0];
      expect(unitPrice).toBe(8);
      expect(speakers[0].reason).toContain("how much I trust you");
      expect(look.shopOffers[2]).toMatchObject({
        name: "Locker rent",
        unitPrice: 2,
        reason: "These terms depend on how much I trust you.",
      });
      const action = { kind: "shop-buy", stockId, stockTag, unitPrice, purseId, goodsId };
      expect(may.act).toContainEqual(expect.objectContaining(action));
      const { value } = await call("play_act", { token, action });
      expect(value.outcome).toMatchObject({ status: "committed" });
      expect(value.look.counted).toContainEqual(expect.objectContaining({ id: purseId, count: 2 }));
      expect(value.look.saleStories).toEqual([
        { id: "tallowmere.cooper", words: "I sold one workbook." },
      ]);
    });
  });
});
