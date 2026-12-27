// test-tier: 0
// test-seconds: 1
// test-claim: A pack binds player prices, named piecework and rent to real resident accounts.
import { validateWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { createSimulatorPackPorts, seedGenesis } from "../src/index.js";
import type { Json } from "./fixtures/lamp-hall.js";
import { hall, ports } from "./scenario/harness.js";

const resident = { actorId: "sec.parent", tillId: "sec.pond" };
const listing = { ...resident, stockId: "sec.crate", unitPrice: 6 };
const wages = {
  ...resident,
  id: "bake",
  name: "Bake a loaf",
  purpose: "wages",
  receiveId: "sec.crate",
  amount: 4,
};
const rent = { ...resident, id: "room", name: "Loft", purpose: "rent", amount: 3 };
const purchase = { ...wages, id: "bread", name: "Bread", purpose: "purchase", amount: 2 };

function build(playerOffers: object[], sale = listing) {
  return hall({
    edit({ docs }) {
      const policy = (docs["policies/behavior.json"] as Json).policy;
      (docs["archetypes/pond.json"] as Json).components["clockgrove.resource"].state.kind = "shell";
      policy.amounts = {
        schemaVersion: 1,
        kinds: [
          {
            kind: "shell",
            one: "shell",
            many: "shells",
            mass: 2,
            splits: true,
            archetypeId: "sec.pond-kind@1",
          },
        ],
      };
      policy.shops = { schemaVersion: 1, money: "shell", listings: [sale], playerOffers };
    },
  });
}

it("builds named player terms and rejects invalid counterparties and piles", async () => {
  const input = await build([wages, rent, purchase]);
  const pack = await validateWorldPack(input.source, createSimulatorPackPorts(ports));
  if (!pack.ok) throw new Error(JSON.stringify(pack.error));
  expect(pack.value.behaviorPolicy?.shops).toEqual({
    schemaVersion: 1,
    money: "shell",
    listings: [listing],
    playerOffers: [wages, rent, purchase],
  });
  const seed = await seedGenesis(input, ports);
  if (!seed.ok) throw new Error(JSON.stringify(seed.error));
  expect(
    seed.value.bundle.state.entities.find((row) => row.objectId === "sec.pond")?.resource,
  ).toEqual({ kind: "shell", quantity: 5 });
  await expect(build([wages, wages])).rejects.toThrow("playerOffers.1.id");
  await expect(build([{ ...rent, amount: 0 }])).rejects.toThrow("playerOffers.0.amount");
  await expect(build([{ ...wages, name: "" }])).rejects.toThrow("playerOffers.0.name");
  await expect(build([{ ...wages, receiveId: "absent" }])).rejects.toThrow(
    "playerOffers.0.receiveId",
  );
  await expect(build([{ ...wages, receiveId: "sec.pond" }])).rejects.toThrow("distinct from money");
  await expect(build([{ ...rent, actorId: "sec.shed" }])).rejects.toThrow("expected a resident");
  await expect(build([{ ...rent, tillId: "sec.crate" }])).rejects.toThrow("shop till");
  await expect(build([], { ...listing, tillId: "absent" })).rejects.toThrow("listings.0.tillId");
});
