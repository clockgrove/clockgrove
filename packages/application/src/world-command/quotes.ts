import type { WorldBehaviorPolicy, WorldState } from "@clockgrove/domain";
import { settledContinuation, shopPrice } from "@clockgrove/kernel";
import { JOURNAL_EVENT_REGISTRY } from "../event-registry.js";
import type { JournalExecuteRequest } from "../journal.js";
import { verifyJournalRequest } from "../journal-verification.js";
import { leftState } from "../partition-state.js";
import { VISITOR_HOLDING } from "../visitor/events.js";
import { decodeWorldContinuation, encodeWorldContinuation } from "../world-continuation.js";
import { followingEvent } from "./record.js";
import type { LockedPartitionState, WorldCommandAppend } from "./types.js";

/** Read before the live rows move. Only completed commands can expose new quotes. */
export function watchQuotes(locked: LockedPartitionState, shops: WorldBehaviorPolicy["shops"]) {
  if (!shops?.listings.length) return;
  const referenced = shops.listings.flatMap(({ stockId, actorId, pricing }) =>
    pricing ? [stockId, actorId, pricing.inputId] : [stockId, actorId],
  );
  // A listed pile shares the seller's reserve with goods they carry.
  const seeds = (state: WorldState) => ({
    referenced,
    things:
      state.deliveries?.flatMap(({ debtor, acceptedAt }) =>
        acceptedAt !== undefined &&
        debtor.kind === "character" &&
        shops.listings.some((row) => row.actorId === debtor.objectId)
          ? [debtor.objectId]
          : [],
      ) ?? [],
  });
  const before = locked.live?.glance(seeds(locked.live.head)) ?? locked.document.state;
  return (request: JournalExecuteRequest, act: WorldCommandAppend): WorldCommandAppend => {
    if (act.outcome !== "committed" || !act.state || !act.events.length) return act;
    const live = act.rowChanges && locked.live;
    const state = live?.glance(seeds(live.head)) ?? act.after?.state ?? live?.head;
    if (!state) throw new TypeError("Missing state for shop quotes");
    const revisions = new Map(state.quoteRevisions?.map((row) => [row.stockId, row.revision]));
    let changed = false;
    for (const { stockId } of shops.listings) {
      const was = shopPrice({ shops }, before, stockId);
      const now = shopPrice({ shops }, state, stockId);
      if (was?.available === now?.available && was?.unitPrice === now?.unitPrice) continue;
      changed = true;
      revisions.set(stockId, state.revision.toString());
    }
    if (!changed) return act;
    const quoteRevisions = Array.from(revisions, ([stockId, revision]) => ({ stockId, revision }));
    const fact = { action: "quotes-changed", revisions: quoteRevisions };
    const events = [
      ...act.events,
      followingEvent(request, act.events, VISITOR_HOLDING, fact, {
        simulationTime: act.events.at(-1)!.simulationTime,
        privacyClass: "operator_evidence",
      }),
    ];
    verifyJournalRequest({ ...request, events }, JOURNAL_EVENT_REGISTRY);
    const commit = live?.amend({ quoteRevisions });
    const next =
      commit?.state ?? leftState(locked, { ...act.after!, state: { ...state, quoteRevisions } });
    const open = act.continuation && decodeWorldContinuation(act.continuation);
    return {
      ...act,
      ...(open && {
        continuation: encodeWorldContinuation({
          ...open,
          continuation: live
            ? live.bindContinuation(open.continuation)
            : settledContinuation(
                open.continuation,
                { ...state, quoteRevisions },
                act.after!.schedules,
              ),
        }),
      }),
      events,
      state: next,
      ...(commit && { rowChanges: commit.rowChanges }),
      stableResult: { ...(act.stableResult as object), stateHash: next.stateHash },
    };
  };
}
