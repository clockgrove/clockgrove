import { decodeResource } from "@clockgrove/world-pack-sdk";
import type { Json } from "../test/fixtures/lamp-hall.js";
import { putResource } from "../test/fixtures/visitor-amounts.js";
import type { SharedPack } from "./shared-world.js";

/** Only the creditor and the friend exchange reports. Neither neighbor hears the deal itself. */
export async function trust({ source, policy, visitor, station, actor }: SharedPack) {
  const master = "beacon.master",
    pilot = "beacon.pilot",
    porter = "beacon.porter";
  const read = (path: string) => decodeResource(source.resources[path]!, path) as Json;
  await actor(source, { ...read("actors/pilot.json"), id: porter });
  visitor.entities.push({ id: porter, name: "Porter", description: "Keeps the spare rooms." });
  for (const id of [master, pilot]) {
    const resident = id === master ? pilot : master;
    const person = visitor.entities.find((e: Json) => e.id === id);
    const trusts = [
      { resident, amount: 9000 },
      { resident: porter, amount: 1000 },
    ];
    person.manner = { ...person.manner, trusts };
  }
  const senses = read("policies/perception.json");
  senses.actors.push(porter);
  senses.policy.modalities.find((m: Json) => m.modality === "sound").range = 100;
  await putResource(source, "policies", "policies/perception.json", senses);
  const path = "policies/deeds.json";
  source.manifest.policies.push({ id: "beacon.deeds", path, version: 1 });
  await putResource(source, "policies", path, {
    type: "clockgrove.deed-policy",
    schemaVersion: 1,
    encounters: ["tell"],
  });
  const promised = { kind: station ? "filter" : "candle", quantity: 2 };
  policy.trading.deliveryRules = [
    { actorId: master, role: "creditor", promised, minTrust: 0, maxTermMs: 300000 },
  ];
  policy.shops.trustTerms = [{ from: 0, rent: 2 }, { from: 5000 }];
  policy.shops.playerOffers = [master, pilot, porter].map((actorId) => ({
    id: actorId,
    actorId,
    purpose: "rent",
    amount: 3,
    tillId: "beacon.till",
    name: station ? "Bunk" : "Cell",
  }));
}
