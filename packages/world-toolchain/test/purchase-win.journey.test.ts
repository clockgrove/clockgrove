// test-tier: 1 (30s)
// test-reason: Starts an installed package
// test-seconds: 11
// test-claim: Living search and fresh walkthroughs settle purchases, rent, wages, sales and accepted exchanges, and report rent that strands the player.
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

it("finds and replays a win that requires buying a barrel", () => market("buy"));
it("earns the barrel price by working for the cooper", () => market("shop-work"));
it("funds the purchase by selling oak", () => market("shop-sell"));
it("wins by accepting another player's exchange", () => market("trade"));

it("exchanges a coin for a barrel by quantity", () => market("amount"));

it("wins by paying the rent", () => market("rent-win"));
it("reports the rent that spends the price of the barrel", () => market("rent-trap"));

async function market(
  mode: "buy" | "rent-win" | "rent-trap" | "shop-work" | "shop-sell" | "trade" | "amount",
) {
  const rent = mode.startsWith("rent");
  const whole = mode === "trade";
  const trade = whole || mode === "amount";
  const earn = mode === "shop-work" || mode === "shop-sell";
  const price = 1;
  const players = trade ? 2 : 1;
  const cwd = await mkdtemp(join(tmpdir(), "purchase-win-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const files = await readPackDirectory(join(import.meta.dirname, "../../../worlds/tallowmere"));
  const manifest = decodeResource(files.manifest, "manifest.json") as Json;
  const resources = { ...files.resources };
  for (const { path } of manifest.rules) delete resources[path];
  manifest.rules = [];
  for (const { path } of manifest.cognitiveSeeds) delete resources[path];
  manifest.cognitiveSeeds = [];
  // A single log pays for exactly one barrel. Trade whole objects in the swap game.
  for (const entry of [...manifest.policies, ...manifest.actors, ...manifest.archetypes]) {
    const path = entry.path;
    const doc = decodeResource(resources[path]!, path) as Json;
    if (path === "policies/clock.json") doc.time = "play";
    else if (path === "policies/behavior.json") {
      const listing = doc.policy.shops.listings[0];
      delete listing.pricing;
      listing.unitPrice = price;
      if (earn) {
        const terms = doc.policy.shops.playerOffers[mode === "shop-work" ? 0 : 1];
        doc.policy.shops.playerOffers = [{ ...terms, amount: price }];
      }
      if (rent) {
        doc.policy.shops.playerOffers = [{ ...doc.policy.shops.playerOffers[2], amount: price }];
        if (mode === "rent-win") doc.policy.shops.listings = [];
      }
      if (trade) {
        delete doc.policy.shops;
        doc.policy.trading = { schemaVersion: 1 };
      }
    } else if (whole && path === "archetypes/bell.json") {
      doc.components = {
        "clockgrove.containment": {
          type: "clockgrove.containment",
          version: 1,
          state: { kind: "object", capacity: 1 },
        },
      };
    } else if (whole && ["actors/purse.json", "actors/hamper.json"].includes(path)) {
      doc.archetype.id = "tallowmere.bell-kind";
      doc.overrides = [];
    } else if (mode === "amount" && path === "actors/hamper.json")
      doc.overrides[0].state.quantity = 1;
    else if (path === "actors/purse.json") doc.overrides[0].state.quantity = earn ? 0 : 1;
    else if (path === "actors/oak.json" && earn)
      doc.overrides = [
        { type: "clockgrove.resource", version: 1, state: { kind: "oak", quantity: 1 } },
        { type: "clockgrove.containment", version: 1, state: { kind: "object", capacity: 1 } },
      ];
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
      maximumPlayers: players,
      entities: policy.entities
        .filter((item) => earn || item.id !== "tallowmere.oak")
        .map((item) =>
          whole && [goodsId, purseId].includes(item.id)
            ? { ...item, discoverBy: "touch" as const }
            : item,
        ),
      mobility: {
        ...policy.mobility,
        archetypes: [
          ...policy.mobility!.archetypes,
          ...(whole ? [{ id: "tallowmere.bell-kind", mobility: "space" as const }] : []),
        ],
        bindings: policy.mobility!.bindings!.map((binding) => ({
          ...binding,
          rules: { ...binding.rules, ...(trade && { give: "allow" as const }), drop: "deny" },
        })),
      },
      games: [
        {
          id: "market",
          name: "Market",
          about: trade ? "Swap the purse and hamper." : "Buy a barrel.",
          players: { min: players, max: players },
          start: { on: trade ? "players" : "world" },
          ...(trade && {
            starts: {
              allocation: { by: "order" as const },
              initial: [purseId, goodsId].map((thing) => ({
                id: thing,
                ...(whole ? { held: [thing] } : { amounts: [{ thing, quantity: 1 }] }),
              })),
              late: { refuse: "Full." },
            },
          }),
          endings: [
            {
              id: "paid",
              name: "Paid",
              how: trade ? "Accept the exchange." : "Pay the cooper.",
              says: "Sold.",
              result: "win",
              when: trade
                ? { is: "acted", act: "trade-accept" }
                : {
                    is: "all",
                    of: [
                      ...(mode === "rent-win"
                        ? []
                        : [{ is: "amount" as const, thing: goodsId, atLeast: 1 }]),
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
  const found = await commands
    .get("pack winnability")!
    .run({ ...options, ...(trade && { "--max-positions": "150" }) });
  if (mode === "rent-trap") {
    const { traps, routes } = found.result as {
      traps: { edge: number }[];
      routes: { edges: { step: object }[] };
    };
    expect(found).toMatchObject({ refusal: { code: "TRAP" }, result: { complete: true } });
    expect(traps.length).toBeGreaterThan(0);
    for (const { edge } of traps)
      expect(routes.edges[edge]!.step).toMatchObject({ act: { kind: "shop-rent" } });
    return;
  }
  if (!trade) expect(found).toMatchObject({ status: "ok", result: { reached: ["paid"] } });
  else expect(found.result).toMatchObject({ reached: ["paid"], complete: false });
  const route = (found.result as { walkthrough: object[] }).walkthrough;
  const purchase = {
    player: 1,
    kind: "offer",
    act: {
      unitPrice: price,
      purseId,
      ...(rent
        ? { kind: "shop-rent", offerId: "loft" }
        : { kind: "shop-buy", stockId: "tallowmere.barrels", goodsId }),
    },
  };

  const replay = (steps: object[]) =>
    commands.get("pack walkthrough")!.run({ ...options, "--steps": JSON.stringify(steps) });
  expect(await replay(route)).toMatchObject({ status: "ok", result: { ending: "paid" } });
  const beforePayment = route.slice(0, -1);
  if (trade) {
    expect(route.slice(-2)).toMatchObject([
      { act: { kind: "trade-offer", ...(!whole && { giveQuantity: 1, wantQuantity: 1 }) } },
      { act: { kind: "trade-accept" } },
    ]);
    expect(await replay(beforePayment)).toMatchObject({ refusal: { code: "NOT_WON" } });
    return;
  }
  expect(route.at(-1)).toEqual(purchase);
  if (earn) {
    expect(beforePayment).toContainEqual({
      player: 1,
      kind: "offer",
      act: {
        kind: mode,
        offerId: mode === "shop-work" ? "cut" : "log",
        goodsId: "tallowmere.oak",
        purseId,
        unitPrice: price,
      },
    });
    const unpaid = route.filter(
      (step) => !("act" in step && (step.act as { kind: string }).kind === mode),
    );
    expect(await replay(unpaid)).toMatchObject({ refusal: { code: "STEP_FAILED" } });
  }
  const changed = { ...purchase, act: { ...purchase.act, unitPrice: 2 } };
  expect(await replay([...beforePayment, changed])).toMatchObject({
    refusal: { code: "STEP_FAILED" },
  });
  expect(await replay(beforePayment)).toMatchObject({ refusal: { code: "NOT_WON" } });
}
