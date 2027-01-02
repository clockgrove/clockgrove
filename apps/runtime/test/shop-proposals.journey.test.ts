// test-tier: 0
// test-seconds: 0.3
// test-claim: A shop payment requires a declared actor command and takes one unit at the agreed price.
import { CAPABILITY_REGISTRY } from "@clockgrove/application";
import { expect, it } from "vitest";
import { actorWorldCommand } from "../src/actor-model.js";

it("authorizes only declared one-unit payments and keeps the payer's quoted price", () => {
  const type = "shop.pay";
  const fields = {
    actorId: "buyer",
    payeeId: "cooper",
    purseId: "wallet",
    tillId: "till",
    purpose: "sale",
    stockId: "stock",
    receiveId: "basket",
    unitPrice: 9,
  };
  const propose = (commands: string[], extra: object = {}) =>
    CAPABILITY_REGISTRY.grantsFor(["runtime:world-command"], {
      commands,
      callsPerTurn: 1,
    }).authorize({ capability: "world.command", input: { type, ...fields, ...extra } } as never);
  expect(propose(["trade.offer"])).toMatchObject({ accepted: false });
  expect(propose([type], { quantity: 2 })).toMatchObject({ accepted: false });
  expect(propose([type], { unitPrice: 0 })).toMatchObject({ accepted: false });
  expect(propose([type])).toMatchObject({ accepted: true, input: { type, ...fields } });
  const { command } = actorWorldCommand(
    { tenantId: "t", worldId: "w", timelineId: "l" } as never,
    "buyer",
    "buy",
    { type, fields },
    "1",
    { epochs: {}, context: {}, issuedAt: 0 } as never,
  );
  expect(command.payload).toEqual({ schemaVersion: 1, ...fields, quantity: 1 });
  expect(command.attribution.effectiveActorId).toBe("buyer");
});
