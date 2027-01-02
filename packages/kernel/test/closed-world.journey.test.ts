// test-tier: 0
// test-seconds: 0.1
// test-claim: Refuses unbacked runtime inventory and packs declaring ecology.sources

import { reduceWorldEvent } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { checkWorldInvariants, executeWorldKernel } from "../src/world.js";
import {
  containmentFixture,
  containmentInput,
  fixturePayload,
  withFixtureInventory,
} from "./containment.scenario.js";

it("refuses unbacked runtime inventory and packs declaring ecology.sources", async () => {
  const world = withFixtureInventory(await containmentFixture(), [
    { objectId: "store", kind: "food", quantity: 3 },
    { objectId: "bowl", kind: "food", quantity: 0 },
  ]);
  for (const [type, payload, path] of [
    [
      "resource.offer",
      { schemaVersion: 1, objectId: "bowl", kind: "food", quantity: 1 },
      "payload.quantity",
    ],
    [
      "object.create",
      fixturePayload(world, "unbacked", { kind: "water", quantity: 1 }),
      "payload.object.resource.quantity",
    ],
  ] as const) {
    expect(
      executeWorldKernel(containmentInput(world, type, payload), { mode: "test" }),
    ).toMatchObject({
      ok: false,
      error: { code: "precondition-failed", check: "resource.closed-world@1", path },
    });
  }
  const empty = executeWorldKernel(
    containmentInput(
      world,
      "object.create",
      fixturePayload(world, "empty", { kind: "food", quantity: 0 }),
    ),
    { mode: "test" },
  );
  if (!empty.ok) throw new Error(empty.error.code);
  const event = empty.result.events[0]!;
  const historic = {
    ...event,
    type: "resource.offered",
    payload: { objectId: "bowl", kind: "food", quantity: 2 },
  };
  expect(
    reduceWorldEvent(world.partition.state, historic as never).entities.map(
      (entity) => entity.resource?.quantity,
    ),
  ).toEqual([2, 3]);
  const created = {
    ...event,
    type: "object.created",
    payload: { object: world.partition.state.entities[1]!, quantityAdded: 3 },
  };
  expect(() =>
    reduceWorldEvent(world.partition.state, { ...historic, type: "resource.appeared" } as never),
  ).toThrow("event.schemaVersion: unsupported schema version");
  for (const forged of [created, historic]) {
    expect(
      checkWorldInvariants(world.partition.state, empty.result.state, [forged] as never),
    ).toEqual({
      code: "invariant-violated",
      check: "resource.closed-world@1",
      path: "events[0].type",
    });
  }
  const policy = {
    ...world.pack.pack.policy,
    ecology: { schemaVersion: 1, sources: [], perishables: [], plants: [] },
  };
  const withSources = { ...world, pack: { ...world.pack, pack: { ...world.pack.pack, policy } } };
  expect(executeWorldKernel(withSources as never, { mode: "test" })).toMatchObject({
    ok: false,
    error: { code: "invalid-input", path: "pack.pack.policy.ecology.sources" },
  });
});

it("refuses a routine.selected event at schema version 1", async () => {
  const world = await containmentFixture();
  const created = executeWorldKernel(
    containmentInput(
      world,
      "object.create",
      fixturePayload(world, "empty", { kind: "food", quantity: 0 }),
    ),
    { mode: "test" },
  );
  if (!created.ok) throw new Error(created.error.code);
  const event = { ...created.result.events[0]!, type: "routine.selected", schemaVersion: 1 };
  expect(() => reduceWorldEvent(world.partition.state, event as never)).toThrow(
    expect.objectContaining({
      path: "event.schemaVersion",
      message: "event.schemaVersion: unsupported schema version",
    }),
  );
});

it("grants a purchase once under its own command ID and records a refund as a bounded removal", async () => {
  const world = withFixtureInventory(await containmentFixture(), [
    { objectId: "store", kind: "food", quantity: 3 },
    { objectId: "bowl", kind: "food", quantity: 0 },
  ]);
  const grant = {
    schemaVersion: 1,
    purchaseId: "cs_test_1",
    principalId: "player-7",
    objectId: "bowl",
    kind: "food",
    quantity: 2,
  };
  expect(
    executeWorldKernel(containmentInput(world, "purchase.grant", grant, "purchase:cs_test_2"), {
      mode: "test",
    }),
  ).toMatchObject({
    ok: false,
    error: {
      code: "precondition-failed",
      check: "resource.purchase-identity@1",
      path: "commandId",
    },
  });
  expect(
    executeWorldKernel(
      containmentInput(world, "purchase.grant", { ...grant, kind: "water" }, "purchase:cs_test_1"),
      { mode: "test" },
    ),
  ).toMatchObject({ ok: false, error: { code: "precondition-failed", path: "payload.kind" } });
  const granted = executeWorldKernel(
    containmentInput(world, "purchase.grant", grant, "purchase:cs_test_1"),
    { mode: "test" },
  );
  if (!granted.ok) throw new Error(JSON.stringify(granted.error));
  expect(granted.result.events.map(({ type, payload }) => ({ type, payload }))).toEqual([
    {
      type: "resource.purchase-granted",
      payload: {
        purchaseId: "cs_test_1",
        principalId: "player-7",
        objectId: "bowl",
        kind: "food",
        quantity: 2,
      },
    },
  ]);
  expect(granted.result.state.entities.map((entity) => entity.resource?.quantity)).toEqual([2, 3]);
  expect(
    reduceWorldEvent(world.partition.state, granted.result.events[0] as never).entities.map(
      (entity) => entity.resource?.quantity,
    ),
  ).toEqual([2, 3]);
  // A journaled grant must account for exactly the material the holder gained.
  expect(
    checkWorldInvariants(world.partition.state, granted.result.state, [
      { ...granted.result.events[0], payload: { ...grant, quantity: 3 } },
    ] as never),
  ).toMatchObject({ code: "invariant-violated" });
  const after = (state: typeof world.partition.state) => ({
    ...world,
    partition: { ...world.partition, state, revision: state.revision },
  });
  const eaten = executeWorldKernel(
    containmentInput(after(granted.result.state), "resource.consume", {
      schemaVersion: 1,
      objectId: "bowl",
      kind: "food",
      quantity: 1,
    }),
    { mode: "test" },
  );
  if (!eaten.ok) throw new Error(JSON.stringify(eaten.error));
  const refunded = executeWorldKernel(
    containmentInput(
      after(eaten.result.state),
      "purchase.refund",
      grant,
      "purchase-refund:cs_test_1",
    ),
    { mode: "test" },
  );
  if (!refunded.ok) throw new Error(JSON.stringify(refunded.error));
  expect(refunded.result.events.map(({ type, payload }) => ({ type, payload }))).toEqual([
    {
      type: "resource.purchase-refunded",
      payload: {
        purchaseId: "cs_test_1",
        principalId: "player-7",
        objectId: "bowl",
        kind: "food",
        quantity: 1,
      },
    },
  ]);
  expect(refunded.result.state.entities.map((entity) => entity.resource?.quantity)).toEqual([0, 3]);
});

// Issue 485: the named eater becomes the event's actor and learns from it, so an actor's own
// command may name only itself; an authority outside the world may name any object.
it("lets a consumption attributed to an object of the world name only itself as the eater", async () => {
  const world = withFixtureInventory(await containmentFixture(), [
    { objectId: "store", kind: "food", quantity: 3 },
    { objectId: "bowl", kind: "food", quantity: 3 },
  ]);
  const consume = (sender: string, consumerId: string) => {
    const input = containmentInput(world, "resource.consume", {
      schemaVersion: 1,
      objectId: "store",
      kind: "food",
      quantity: 1,
      consumerId,
    });
    const attribution = { ...input.attribution, effectiveActorId: sender };
    const { authorityDecisionId: _authority, ...intent } = attribution as {
      authorityDecisionId?: string;
    };
    const command = { ...(input.input as { command: object }).command, attribution: intent };
    return executeWorldKernel(
      { ...input, attribution, input: { ...input.input, command } } as never,
      { mode: "test" },
    );
  };
  expect(consume("bowl", "store")).toMatchObject({
    ok: false,
    error: {
      code: "precondition-failed",
      check: "resource.consumer@1",
      path: "payload.consumerId",
    },
  });
  expect(consume("bowl", "bowl").ok).toBe(true);
  expect(consume("operator-outside-the-world", "bowl").ok).toBe(true);
});
