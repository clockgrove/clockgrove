// test-tier: 0
// test-seconds: 3
// test-claim: Living winnability finds a paid barrel and walkthrough buys it again in a fresh world.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { PACK_COMMANDS } from "../../simulator/cli/commands/pack.js";
import { readPackDirectory } from "../../simulator/cli/pack-source.js";
import { type Json, sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import { editVisitorPolicy, writePack } from "../../simulator/test/fixtures/winnability.js";
import { decodeResource, encodeResource } from "../../world-pack-sdk/src/index.js";
import { livingCommands } from "../src/living-checks.js";

it("finds and replays a win that requires buying a barrel", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "purchase-win-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const files = await readPackDirectory(join(import.meta.dirname, "../../../worlds/tallowmere"));
  const manifest = decodeResource(files.manifest, "manifest.json") as Json;
  const resources = { ...files.resources };
  for (const { path } of manifest.rules) delete resources[path];
  manifest.rules = [];
  for (const { path } of manifest.cognitiveSeeds) delete resources[path];
  manifest.cognitiveSeeds = [];
  // One coin buys one barrel. Keep the yard game finite without needing
  // to guess how many coins can be split from an uncounted purse.
  for (const entry of [...manifest.policies, ...manifest.actors]) {
    const path = entry.path;
    const doc = decodeResource(resources[path]!, path) as Json;
    if (path === "policies/clock.json") doc.time = "play";
    else if (path === "policies/behavior.json") {
      const listing = doc.policy.shops.listings[0];
      delete listing.pricing;
      listing.unitPrice = 1;
    } else if (path === "actors/purse.json") doc.overrides[0].state.quantity = 1;
    else continue;
    resources[path] = encodeResource(doc);
    entry.sha256 = await sha256Hex(resources[path]);
  }
  const goodsId = "tallowmere.hamper",
    purseId = "tallowmere.purse";
  await writePack(
    cwd,
    await editVisitorPolicy({ manifest, resources, dependencyArtifacts: [] }, (policy) => ({
      ...policy,
      livingOnly: true,
      entrySpaceId: "tallowmere.yard",
      spaces: policy.spaces.map((space) => ({ ...space, exits: [] })),
      entities: policy.entities.filter((item) => item.id !== "tallowmere.oak"),
      mobility: {
        ...policy.mobility,
        bindings: policy.mobility!.bindings!.map((binding) => ({
          ...binding,
          rules: { ...binding.rules, drop: "deny" },
        })),
      },
      games: [
        {
          id: "market",
          name: "Market",
          about: "Buy a barrel.",
          players: { min: 1, max: 1 },
          start: { on: "world" },
          endings: [
            {
              id: "paid",
              name: "Paid",
              how: "Pay the cooper.",
              says: "Sold.",
              result: "win",
              when: {
                is: "all",
                of: [
                  { is: "amount", thing: goodsId, atLeast: 1 },
                  { is: "amount", thing: purseId, atMost: 0 },
                ],
              },
            },
          ],
        },
      ],
    })),
  );
  const commands = livingCommands(new Map(PACK_COMMANDS), async () => {
    throw Error("Expected flat steps");
  });
  const options = { "--pack": cwd, "--game": "market" };
  const found = await commands.get("pack winnability")!.run(options);
  expect(found).toMatchObject({ status: "ok", result: { reached: ["paid"] } });
  const route = (found.result as { walkthrough: object[] }).walkthrough;
  const purchase = {
    player: 1,
    kind: "offer",
    act: { kind: "shop-buy", stockId: "tallowmere.barrels", unitPrice: 1, purseId, goodsId },
  };
  expect(route.at(-1)).toEqual(purchase);
  const replay = (steps: object[]) =>
    commands.get("pack walkthrough")!.run({ ...options, "--steps": JSON.stringify(steps) });
  expect(await replay(route)).toMatchObject({ status: "ok", result: { ending: "paid" } });
  const pickup = route.slice(0, -1);
  const changed = { ...purchase, act: { ...purchase.act, unitPrice: 2 } };
  expect(await replay([...pickup, changed])).toMatchObject({ refusal: { code: "STEP_FAILED" } });
  expect(await replay(pickup)).toMatchObject({ refusal: { code: "NOT_WON" } });
});
