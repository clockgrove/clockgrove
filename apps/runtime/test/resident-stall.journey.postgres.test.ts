// test-tier: 1
// test-seconds: 30
// test-claim: The absent stall owner returns to the proceeds and a witnessed account of the sale.
// test-reason: A posted stall, resident work and the returning guest's account share the Worker journal.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it, onTestFinished } from "vitest";
import { type Json, sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
import {
  editVisitorPolicy,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
import { guestWorlds } from "./guest-shared-world.js";
import { comeInAmounts, putResource } from "./visitor-fixture.js";

it("accounts for a resident purchase while the owner is away", { timeout: 120_000 }, async () => {
  const pack = await mkdtemp(join(tmpdir(), "resident-stall-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  const source = await buildVisitorWorldSource(true);
  await comeInAmounts(source, { hammer: ["log", 4], chair: ["coin", 9] });
  const read = (path: string) => decodeResource(source.resources[path]!, path) as Json;
  const pilot = "actors/pilot.json";
  const witness = read(pilot);
  witness.placement.space.id = "beacon.hall";
  source.resources[pilot] = encodeResource(witness);
  source.manifest.actors.find((a: Json) => a.path === pilot).sha256 = await sha256Hex(
    source.resources[pilot],
  );
  const clock = "policies/clock.json";
  await putResource(source, "policies", clock, { ...read(clock), time: "play" });
  const path = "policies/behavior.json";
  const behavior = read(path);
  behavior.policy.ownership = { schemaVersion: 1 };
  behavior.policy.shops = { schemaVersion: 1, money: "coin", listings: [] };
  behavior.policy.utility.work = {
    schemaVersion: 1,
    weight: 10000,
    turnMs: 60000n,
    restMs: 60000n,
    reach: 5000,
    hours: { startMs: 900000n, endMs: 1800000n },
    kinds: [{ kind: "buy", words: "Buy logs", act: "shop.pay", urgency: 10000 }],
    goods: { worth: { coin: 1, log: 4 }, keeps: { coin: 1, log: 2 } },
    residents: [{ actorId: "beacon.master", tasks: ["buy"] }],
  };
  await putResource(source, "policies", path, behavior);
  await writePack(
    pack,
    await editVisitorPolicy(source, (p) => ({ ...p, sharedGuests: true, livingOnly: true })),
  );
  const { call } = await (await guestWorlds(onTestFinished))("sale", true, pack, {
    modelsOff: true,
  });
  const play = async (tool: string, args: Record<string, unknown>) => {
    const { value, error, text } = await call(tool, args);
    expect(error, text).toBe(false);
    return value;
  };
  const { token, invitation } = await play("play_start", { name: "Ada", time: "play" });
  const ben = await play("play_join", { invitation, name: "Ben" });
  const act = async (action: object, who = token) => {
    const value = await play("play_act", { token: who, action });
    expect(value.outcome, JSON.stringify(value.outcome)).toMatchObject({ status: "committed" });
    return value.look;
  };
  const stockId = "beacon.hammer",
    tillId = "beacon.chair";
  for (const thingId of [stockId, tillId]) {
    await act({ kind: "carry", act: "pickup", thingId });
    await act({
      kind: "amount-give",
      objectId: thingId,
      quantity: thingId === stockId ? 1 : 5,
      to: "beacon.master",
    });
    await act({ kind: "own-claim", objectId: thingId });
    await act({ kind: "carry", act: "drop", thingId });
  }
  await act({ kind: "stall-post", stockId, tillId, unitPrice: 3 });
  await play("play_leave", { token });
  await act({ kind: "sleep", minutes: 20 }, ben.token);
  const back = await play("play_join", { token });
  expect(back.away?.lines).toEqual(["Day 1 00:15 Your stall sold 1 log to Keeper for 3 coins."]);
  const look = await act({ kind: "carry", act: "pickup", thingId: tillId });
  expect(look.counted).toEqual([{ id: tillId, count: 7, unit: "coins" }]);
});
