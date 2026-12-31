import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { type FixtureSource, type Json, sha256Hex } from "../test/fixtures/lamp-hall.js";
import { comeInAmounts, putResource } from "../test/fixtures/visitor-amounts.js";
import { buildVisitorWorldSource } from "../test/fixtures/visitor-world.js";
import { editVisitorPolicy } from "../test/fixtures/winnability.js";
import { council } from "./shared-council.js";
import { economy } from "./shared-economy.js";
import { trust } from "./shared-trust.js";

export interface SharedPack {
  actor: typeof actor;
  source: FixtureSource;
  policy: Json;
  visitor: Json;
  money: string;
  station: boolean;
}

async function actor(source: FixtureSource, value: Json) {
  const { id } = value;
  const path = "actors/" + id.split(".")[1] + ".json";
  const bytes = encodeResource(value);
  source.resources[path] = bytes;
  const entry = source.manifest.actors.find((a: Json) => a.path === path);
  const item = { id, path, version: 1, sha256: await sha256Hex(bytes) };
  if (entry) Object.assign(entry, item);
  else source.manifest.actors.push(item);
}

/** Build the same two example packs used by the player and simulator journeys. */
export async function sharedSource(station: boolean) {
  const source = await buildVisitorWorldSource(true);
  const { resources, manifest } = source;
  const read = (path: string) => decodeResource(resources[path]!, path) as Json;
  for (const { path } of manifest.rules) delete resources[path];
  manifest.rules = [];
  const money = station ? "ration-credit" : "penny";
  const goods = station ? "filter" : "candle";
  await comeInAmounts(source, { hammer: [goods, 4], chair: [money, 12] });
  const pilot = read("actors/pilot.json");
  pilot.placement = { space: { id: "beacon.hall", version: 1 }, coordinates: [200n, 20n] };
  await actor(source, pilot);
  for (const [name, base] of [
    ["stock", "hammer"],
    ["till", "chair"],
  ] as const) {
    const value = read("actors/" + base + ".json");
    value.id = "beacon." + name;
    value.placement.coordinates = [10n, 20n];
    await actor(source, value);
  }
  const clock = "policies/clock.json";
  await putResource(source, "policies", clock, { ...read(clock), time: "play" });
  const path = "policies/behavior.json";
  const behavior = read(path);
  const { policy } = behavior;
  policy.environment.dayLengthMs = 3600000n;
  policy.environment.phases[1].startMs = 1800000n;
  policy.environment.weatherSegments.splice(1);
  policy.ownership = { schemaVersion: 1, open: [] };
  policy.shops = { schemaVersion: 1, money, listings: [] };
  policy.utility.work = {
    schemaVersion: 1,
    weight: 10000,
    turnMs: 60000n,
    restMs: 60000n,
    reach: 5000,
    hours: { startMs: 0n, endMs: 1800000n },
    kinds: [
      {
        kind: "buy",
        words: "Restock",
        act: "shop.pay",
        urgency: 10000,
        hours: { startMs: 900000n, endMs: 1800000n },
      },
    ],
    goods: { worth: { [money]: 1, [goods]: 4 }, keeps: { [money]: 1, [goods]: 2 } },
    residents: [],
  };
  const currency = policy.amounts.kinds.find((k: Json) => k.kind === money);
  currency.one = station ? "ration credit" : "penny";
  currency.many = station ? "ration credits" : "pennies";
  const visitor = read("policies/visitors.json");
  manifest.id = station ? "example.station" : "example.monastery";
  visitor.mobility.bindings.find((b: Json) => b.scopeType === "world").scopeId = manifest.id;
  Object.assign(visitor, {
    sharedGuests: true,
    livingOnly: true,
    steppedOutBody: "out",
    opening: station
      ? "The station issues ration credits."
      : "The monastery kitchen needs honey from the hives.",
    actLengths: { claim: 0, access: 0, move: 0, pickup: 0, drop: 0 },
  });
  const label = (id: string, name: string, description: string) =>
    Object.assign(
      visitor.entities.find((e: Json) => e.id === id),
      { name, description },
    );
  label("beacon.hammer", station ? "Filter case" : "Candle box", "A stack for the stall.");
  label("beacon.chair", "Purse", "A purse of " + currency.many + ".");
  visitor.entities.push(
    { id: "beacon.stock", name: goods, description: "Stock on sale." },
    { id: "beacon.till", name: "Till", description: "The shop's takings." },
  );
  const pack = { actor, source, policy, visitor, money, station };
  council(pack);
  await trust(pack);
  await economy(pack);
  await putResource(source, "policies", path, behavior);
  return editVisitorPolicy(source, () => visitor);
}
