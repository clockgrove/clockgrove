import type { SimTimeMs } from "@clockgrove/contracts";
import { type WorldState, withPrivateHoldings } from "@clockgrove/domain";
import {
  isPlaced,
  restoreNamedRandomState,
  serializeNamedRandomState,
  settleHoldings,
  shuffleNamedRandomStream,
  type VisitorMap,
  visitorsOf,
} from "@clockgrove/kernel";
import { JOURNAL_EVENT_REGISTRY } from "../event-registry.js";
import type { JournalEventDraft, JournalExecuteRequest } from "../journal.js";
import { verifyJournalRequest } from "../journal-verification.js";
import { encodePartitionState } from "../partition-state.js";
import { holdingEvent } from "./record.js";
import type { Dealt, LockedPartitionState, WorldCommandAppend } from "./types.js";

/** `before`, with the hands these visitors and `games` call for dealt, and the others put away. */
export function dealHands(
  declared: NonNullable<VisitorMap["holdings"]>,
  before: Dealt,
  visitors: ReturnType<typeof visitorsOf>,
  games: WorldState["games"],
  explore?: LockedPartitionState["exploreOutcome"],
): Dealt {
  let { randomState } = before;
  const { held, facts } = settleHoldings(
    declared,
    before.held,
    // A player who only stepped out of play keeps their hand; else a step out would trade it in.
    { visitors: visitors.all().filter((body) => isPlaced(body) || body.steppedOut), games },
    (stream, pieces) => {
      const shuffled = shuffleNamedRandomStream(
        restoreNamedRandomState(randomState),
        stream,
        pieces,
        explore,
      );
      randomState = serializeNamedRandomState(shuffled.randomState);
      return shuffled.order;
    },
  );
  return { held, facts: [...before.facts, ...facts], randomState };
}

/**
 * The act with what it did to the pieces the world deals, each as a private event after all the
 * others: the hands of whoever left or stopped playing, the decks nobody holds any more, and a hand
 * for whoever has none. They are written with the act or not at all, and its answer does not say so.
 */
export function withHoldings(
  request: JournalExecuteRequest,
  locked: LockedPartitionState,
  append: WorldCommandAppend,
  policy: Pick<VisitorMap, "holdings"> | undefined,
  retain = false,
): WorldCommandAppend {
  // The state an act left is handed over for what follows from it alone, and goes no further.
  const { after, dealt, ...rest } = append;
  const act = retain && after ? { ...rest, after } : rest;
  const { events, state, rowChanges } = act;
  if (
    !policy?.holdings?.length ||
    act.outcome !== "committed" ||
    state === undefined ||
    !events.length ||
    // An unfinished step's last part settles them all.
    act.continuation ||
    locked.physicalBranch
  )
    return act;
  const live = rowChanges && locked.live;
  if (!live && !after) throw new TypeError("an act's state is unavailable to its holdings");
  const left = live ? live.head : after!.state;
  // What the games asked of was dealt before any of them ended: go on from there.
  const {
    held,
    facts,
    randomState: random,
  } = dealHands(
    policy.holdings,
    dealt ?? {
      held: left.privateHoldings,
      facts: [],
      randomState: live ? live.randomState : after!.randomState,
    },
    live ? live.visitors : visitorsOf(left),
    left.games,
    locked.exploreOutcome,
  );
  if (!facts.length) return act;
  const time = events.at(-1)!.simulationTime as SimTimeMs;
  const all: JournalEventDraft[] = [...events];
  for (const fact of facts) all.push(holdingEvent(request, all, time, fact));
  verifyJournalRequest({ ...request, events: all }, JOURNAL_EVENT_REGISTRY);
  const commit = live?.amend({ privateHoldings: held }, random);
  const leftAfter = after && {
    ...after,
    state: withPrivateHoldings(after.state, held),
    randomState: random,
  };
  const next = commit?.state ?? encodePartitionState(leftAfter!);
  return {
    ...act,
    ...(retain && leftAfter && { after: leftAfter }),
    events: all,
    state: next,
    ...(commit && { rowChanges: commit.rowChanges }),
    stableResult: { ...(act.stableResult as object), stateHash: next.stateHash },
  };
}
