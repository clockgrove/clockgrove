// test-tier: 0
// test-seconds: 1
// test-claim: A pack prices real stock in its own counted money and refuses invalid shop terms.
import { validateWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { createSimulatorPackPorts, seedGenesis } from "../src/index.js";
import { type Json, sha256Hex } from "./fixtures/lamp-hall.js";
import { hall } from "./scenario/harness.js";

const listing = { actorId: "sec.parent", stockId: "sec.crate", unitPrice: 6 };
const shop = (listings: object[], money = "shell", splits = true) =>
  hall({
    edit: ({ docs }) => {
      const policy = (docs["policies/behavior.json"] as Json).policy;
      policy.amounts = {
        schemaVersion: 1,
        kinds: [
          {
            kind: "shell",
            one: "shell",
            many: "shells",
            mass: 2,
            splits,
            archetypeId: "sec.crate-kind@1",
          },
        ],
      };
      policy.shops = { schemaVersion: 1, money, listings };
    },
  });

it("prices a resident's seeded stock in shells", async () => {
  const input = await shop([listing]);
  const ports = { sha256: sha256Hex };
  const pack = await validateWorldPack(input.source, createSimulatorPackPorts(ports));
  if (!pack.ok) throw new Error(JSON.stringify(pack.error));
  expect(pack.value.behaviorPolicy?.shops).toEqual({
    schemaVersion: 1,
    money: "shell",
    listings: [{ actorId: "sec.parent", stockId: "sec.crate", unitPrice: 6 }],
  });
  const seed = await seedGenesis(input, ports);
  if (!seed.ok) throw new Error(JSON.stringify(seed.error));
  expect(
    seed.value.bundle.state.entities.find((e) => e.objectId === "sec.crate")?.resource,
  ).toEqual({ kind: "food", quantity: 3 });

  await expect(shop([listing], "brass")).rejects.toThrow("policy.shops.money");
  await expect(shop([listing], "shell", false)).rejects.toThrow("policy.shops.money");
  for (const unitPrice of [1.5, Number.MAX_SAFE_INTEGER + 1])
    await expect(shop([{ ...listing, unitPrice }])).rejects.toThrow(
      "resource numbers must be safe integers",
    );
  for (const unitPrice of [0, -1])
    await expect(shop([{ ...listing, unitPrice }])).rejects.toThrow("listings.0.unitPrice");
  await expect(shop([listing, { ...listing, actorId: "sec.child" }])).rejects.toThrow(
    "listings.1.stockId",
  );
  await expect(shop([{ ...listing, actorId: "sec.absent" }])).rejects.toThrow("listings.0.actorId");
  await expect(shop([{ ...listing, stockId: "sec.child" }])).rejects.toThrow(
    "shop stock must be a resource",
  );
});
