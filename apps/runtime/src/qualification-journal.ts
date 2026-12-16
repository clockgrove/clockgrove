import { createHash } from "node:crypto";
import {
  decodeCanonicalNode,
  decodePartitionState,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  plainValue,
  type RuntimeAuthorizationContext,
  WORLD_KERNEL_EVENT_TYPES,
  type WorldCommandResult,
  type WorldPartitionScope,
  worldStateHash,
} from "@clockgrove/application";
import type { StreamId } from "@clockgrove/contracts";
import {
  canonicalBytes,
  sha256Hex,
  type WorldKernelOutcome,
  type WorldSemanticEvent,
} from "@clockgrove/kernel";
import {
  installAuthorization,
  type PostgreSqlClient,
  PostgreSqlJournalRangeSource,
  readCommittedPartition,
} from "@clockgrove/persistence";

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Qualification Journal mismatch");
}

const hash = (value: unknown) => sha256Hex(canonicalBytes(plainValue(value)));

function kernelEvent(payload: unknown) {
  return plainValue(
    decodeCanonicalNode((payload as { kernelEvent: unknown }).kernelEvent),
  ) as WorldSemanticEvent;
}

/** One rollback-only plan. A retry returns its old receipt, including the original events. */
export class QualificationJournal {
  private readonly decided = new Map<string, string>();
  private readonly eventIds: string[] = [];
  private receipts = 0;

  receipt(
    result: WorldCommandResult,
    captured: WorldKernelOutcome | undefined,
    expectedCommandId?: string,
  ): void {
    const { commandId, outcome, value, events } = result;
    check(expectedCommandId === undefined || commandId === expectedCommandId);
    this.receipts++;
    if (captured === undefined) {
      check(this.decided.get(commandId) === hash(result));
      return;
    }
    check(!this.decided.has(commandId));
    if (captured.ok) {
      const { state, complete, events: drafts } = captured.result;
      check(outcome === "committed" && events.length === drafts.length);
      check(
        hash(value) ===
          hash({
            status: "committed",
            revision: String(state.revision),
            simulationTime: String(state.simulationTime),
            complete,
            eventCount: drafts.length,
            stateHash: worldStateHash(state),
          }),
      );
      for (const [index, event] of events.entries()) {
        const draft = drafts[index];
        check(event.commandId === commandId && event.eventId === `${commandId}:event:${index}`);
        check(
          draft && event.type === draft.type && hash(kernelEvent(event.payload)) === hash(draft),
        );
        this.eventIds.push(event.eventId);
      }
    } else {
      const { code, path, check: rule } = captured.error;
      check(outcome === "rejected" && events.length === 0);
      check(
        hash(value) ===
          hash({
            status: "refused",
            refusal: { code, path, ...(rule === undefined ? {} : { check: rule }) },
          }),
      );
    }
    this.decided.set(commandId, hash(result));
  }

  async verify(
    client: PostgreSqlClient,
    authorization: RuntimeAuthorizationContext,
    scope: WorldPartitionScope,
    streamId: StreamId,
  ) {
    await installAuthorization(client, authorization);
    const partition = await readCommittedPartition(client, scope);
    check(partition && !partition.continuationOpen && partition.streamId === streamId);
    decodePartitionState(partition.stored, partition.cognition);

    const reader = new JournalRangeReader(
      new PostgreSqlJournalRangeSource(client, authorization),
      JOURNAL_EVENT_REGISTRY,
    );
    const types = new Set(WORLD_KERNEL_EVENT_TYPES);
    const digest = createHash("sha256");
    let count = 0;
    // Match test/journal-parity.ts's page size and simulator/cli/reference.ts's KernelEventStream.
    const size = 2_000n;
    const { tenantId, timelineId } = scope;
    for (let from = 1n; from <= partition.coveredStreamSequence + 1n; from += size) {
      const page = await reader.readStream(
        { tenantId, timelineId, streamId },
        { from, to: from + size - 1n },
      );
      check(from + BigInt(page.length) - 1n <= partition.coveredStreamSequence);
      for (const event of page) {
        if (!types.has(event.type)) continue;
        check(event.eventId === this.eventIds[count++]);
        const kernel = kernelEvent(event.payload);
        const { authorityDecisionId: _decision, ...attribution } = kernel.attribution;
        const bytes = canonicalBytes({ ...kernel, attribution });
        digest.update(`${bytes.length}:`);
        digest.update(bytes);
      }
      if (BigInt(page.length) < size) {
        check(from + BigInt(page.length) - 1n === partition.coveredStreamSequence);
        break;
      }
    }
    check(count === this.eventIds.length);
    return {
      finalStateHash: partition.stored.stateHash,
      events: `${count}:${digest.digest("hex")}`,
      receipts: this.receipts,
    };
  }
}
