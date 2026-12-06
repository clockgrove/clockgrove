// A duplicate Queue delivery, run against a hosted environment by the cloud suite and against a
// local world by ./queue-delivery-safety.postgres.test.ts, through the runtime's HTTP surface alone:
// the owner advances the world, waits until its world-reactions message is consumed, then replays
// that message through its source Queue. The duplicate must change neither the journal head nor
// the consumed message.
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/application";
import type { CommandEnvelope } from "@clockgrove/contracts";
import { expect } from "vitest";
import type { RuntimeStateView } from "../src/inspector.js";

export interface QueueDeliveryTarget {
  /** POSTs `body` as JSON to `path` as the world's owner. */
  request(path: string, body: unknown): Promise<{ status: number; body: unknown }>;
  readonly scope: {
    readonly tenantId: string;
    readonly worldId: string;
    readonly timelineId: string;
    readonly spaceId: string;
  };
  advance(commandId: string, targetTime: bigint): CommandEnvelope<string, unknown>;
  readonly commandId: string;
  /** How long the message may take to be consumed. */
  readonly deadlineMs: number;
  /** Called once the message is consumed, before the duplicate. */
  consumed?(): Promise<void>;
  /** Waits long enough for the duplicate to have been delivered. */
  settle(): Promise<void>;
}

export async function duplicateQueueDelivery(
  target: QueueDeliveryTarget,
): Promise<{ messageId: string; journalHead: bigint }> {
  const { scope } = target;
  const messageId = `${target.commandId}:dispatch:world-reactions`;
  const state = async () => {
    const response = await target.request("/v1/runtime/runtime-state", {
      schemaVersion: 1,
      ...scope,
    });
    expect(response.status).toBe(200);
    if (!Array.isArray(response.body)) throw new Error("expected a canonical-node response");
    const view = decodeCanonicalNode(response.body) as RuntimeStateView;
    const backlog = view.worldReactions.value;
    if (backlog.redacted || backlog.unconsumed === null)
      throw new Error("the world-reactions backlog is redacted from the owner");
    const total = Object.values(backlog.unconsumed).reduce((sum, count) => sum + count, 0);
    // Only a complete page shows that a message absent from it is consumed.
    const consumed =
      total === backlog.oldest.length && backlog.oldest.every((row) => row.messageId !== messageId);
    return { view, consumed, total };
  };

  const before = await state();
  const command = target.advance(
    target.commandId,
    before.view.clock.value.simulationTime + 60_000n,
  );
  const submitted = await target.request("/v1/runtime/commands", {
    schemaVersion: 1,
    ...scope,
    routingEpoch: "1",
    authorityEpoch: "1",
    command: encodeCanonicalNode(command),
  });
  expect(submitted.status).toBe(200);

  const deadline = Date.now() + target.deadlineMs;
  let committed = await state();
  while (!committed.consumed) {
    if (Date.now() > deadline)
      throw new Error(
        `${messageId} was not seen consumed within ${target.deadlineMs} ms (${committed.total} unconsumed in the scope)`,
      );
    await new Promise((resolve) => setTimeout(resolve, 250));
    committed = await state();
  }
  const { journalHead } = committed.view.placement.value;
  await target.consumed?.();

  expect(
    await target.request("/v1/runtime/actions", {
      schemaVersion: 1,
      ...scope,
      action: "replay-message",
      messageId,
    }),
  ).toEqual({ status: 200, body: { action: "replay-message", messageId, outcome: "replayed" } });
  await target.settle();
  const after = await state();
  expect(after.view.placement.value.journalHead).toBe(journalHead);
  expect(after.consumed).toBe(true);
  return { messageId, journalHead };
}
