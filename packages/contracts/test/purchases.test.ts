import { expect, it } from "vitest";
import { ContractDecodeError, decodePurchaseRequest } from "../src/index.js";

const grant = {
  version: 1,
  tenantId: "tenant-1",
  worldId: "world-1",
  timelineId: "main",
  spaceId: "space-1",
  action: "grant",
  purchaseId: "cs_test_1",
  principalId: "player-1",
  objectId: "fixture.household-food",
  resourceKind: "food",
  quantity: 2,
};

it("lets a purchase grant only a thing into a holder, under its purchase id, never know-how or an attribute", () => {
  expect(decodePurchaseRequest(grant)).toMatchObject({
    purchaseId: "cs_test_1",
    objectId: "fixture.household-food",
    resourceKind: "food",
    quantity: 2,
  });
  for (const extra of [{ knowHow: "simple-locks" }, { attribute: "strength" }, { tiredness: 0 }])
    expect(() => decodePurchaseRequest({ ...grant, ...extra })).toThrow(ContractDecodeError);
  for (const resourceKind of ["simple-locks", "strength", "skill"])
    expect(() => decodePurchaseRequest({ ...grant, resourceKind })).toThrow(ContractDecodeError);
});
