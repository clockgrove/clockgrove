// test-tier: 1
// test-seconds: 6
// test-claim: A station and an abbey sustain resident trade through a supply interruption and replay ten days exactly.
// test-reason: Installs both packs and advances their resident decisions in the simulator.

import { shopPrice } from "@clockgrove/kernel";
import { createSimulatorPackPorts } from "@clockgrove/simulator";
import { buildWorldPack, decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { sharedSource } from "../../../packages/simulator/examples/shared-world.js";
import type { Json } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import {
  advance,
  ports,
  runOk,
  scenario,
} from "../../../packages/simulator/test/scenario/harness.js";

const day = 3600000n;
it.each([true, false])("sustains the community (station %s)", async (station) => {
  const source = await sharedSource(station);
  const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const { id, version } = source.manifest;
  const { policy } = decodeResource(
    source.resources["policies/behavior.json"]!,
    "policies/behavior.json",
  ) as Json;
  const { artifact } = built.value;
  async function run(to: bigint) {
    const steps = [];
    for (let end = day; end < to; end += day)
      steps.push(advance("day-" + end, end, "fast-forward"));
    steps.push(advance("work", to, "fast-forward"));
    const { bundle } = await runOk({
      source,
      artifact,
      scenario: scenario({ pack: { id, version }, steps }),
    });
    const { events, finalState, replay } = bundle.runs[0]!;
    expect(finalState.simulationTime).toBe(to);
    expect(replay.matches).toBe(true);
    const quantity = (name: string) =>
      finalState.entities.find((e) => e.objectId === `crew.${name}`)!.resource!.quantity;
    return {
      events: events as unknown as Json[],
      quantity,
      quote: shopPrice(policy, finalState, "crew.stock"),
    };
  }
  const usual = "I have enough supplies at the usual price.";
  expect((await run(2n * day)).quote).toMatchObject({ available: 3, unitPrice: 2, reason: usual });
  const shortage = await run(5n * day + 22n * 60000n);
  expect(shortage.quantity("supply")).toBe(0);
  expect(shortage.quote).toMatchObject({
    actorId: "crew.maker",
    available: 1,
    unitPrice: station ? 5 : 4,
    reason: "I have to pay more to replace my supplies.",
  });
  const { events, quantity, quote } = await run(10n * day + 100000n);
  expect(quote).toMatchObject({ available: 5, unitPrice: 2, reason: usual });
  expect(["reserve", "supply", "bag", "stock", "basket", "cash", "till"].map(quantity)).toEqual([
    0,
    8,
    0,
    5,
    10,
    station ? 48 : 52,
    station ? 32 : 28,
  ]);
  expect(["material", "products"].map(quantity)).toEqual([0, 30]);
  const dear = station ? 5 : 4;
  for (const [n, price] of [2, 2, dear, dear, dear, dear, 2, 2, 2, 2].entries()) {
    const daily = events.filter((e) => Number(e.simulationTime / day) === n);
    const rows = (type: string) => daily.filter((e) => e.type === type).map((e) => e.payload);
    const producing = n < 3 || n >= 6;
    expect(
      rows("resource.transferred")
        .filter((p) => p.toObjectId === "crew.bag")
        .map((p) => [p.fromObjectId, p.kind, p.quantity]),
    ).toEqual(producing ? [["crew.supply", station ? "gauze" : "honey", 1]] : []);
    const staff = ["beacon.master", "beacon.pilot", "beacon.porter"];
    expect(
      rows("amount.made")
        .filter((p) => p.actorId !== "crew.maker")
        .map((p) => p.actorId),
    ).toEqual(staff);
    expect(
      rows("amount.made")
        .filter((p) => p.actorId === "crew.maker")
        .map((p) => [p.actorId, p.made.kind, p.made.quantity]),
    ).toEqual(producing ? [["crew.maker", station ? "dressing" : "cake", 2]] : []);
    expect(
      rows("shop.paid").map((p) => [
        p.actorId,
        p.payeeId,
        p.money.kind,
        p.money.quantity,
        p.goods.quantity,
      ]),
    ).toEqual([["crew.buyer", "crew.maker", station ? "ration-credit" : "penny", price, 1]]);
    expect(
      daily
        .filter((e) => e.type === "character.arrived" && e.simulationTime % day >= day / 2n)
        .map((e) => [e.payload.objectId, e.payload.spaceId]),
    ).toEqual([
      ...staff.map((id) => [id, "beacon.hall"]),
      ["crew.buyer", station ? "orb.berth" : "abb.cells"],
      ["crew.maker", station ? "orb.dock" : "abb.hives"],
    ]);
  }
});
