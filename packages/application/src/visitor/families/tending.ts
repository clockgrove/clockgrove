import { decodeOpaqueId } from "@clockgrove/contracts";
import { createWorldState, reduceWorldEvent } from "@clockgrove/domain";
import {
  decideVisitorTending,
  perceiveVisitorUse,
  TENDING_USES,
  type TendingUse,
} from "@clockgrove/kernel";
import { heldBy, refused, settling, withPerceptions } from "../act.js";
import { causedEvents } from "../causing.js";
import { VISITOR_USE } from "../events.js";
import type { VisitorFamily } from "../family.js";
import { findOperands } from "../finding.js";
import { holdsOnly, joined, textsIn } from "../reading.js";

declare module "../family.js" {
  interface VisitorFamilies {
    tending: { readonly tending: Parameters<typeof decideVisitorTending>[4] };
  }
}

const isTending = (use: unknown): use is TendingUse =>
  (TENDING_USES as readonly unknown[]).includes(use);

/** Showing a held thing to a character or an animal, and feeding, leading or bandaging them. */
export const tendingFamily: VisitorFamily<"tending"> = {
  id: "tending",
  commands: [VISITOR_USE],
  events: [VISITOR_USE],
  perceived: true,
  decode({ payload }) {
    const { use, toolId, targetId } = payload;
    if (!isTending(use) || !holdsOnly(payload, "toolId", "targetId", "use")) return undefined;
    return joined({
      tending: {
        toolId: decodeOpaqueId(toolId, "ObjectId"),
        targetId: decodeOpaqueId(targetId, "ObjectId"),
        use,
      },
    });
  },
  reads: ({ payload }) => ({ named: textsIn(payload) }),
  run(act, { tending }) {
    const { current, state, spaceId, commandId, installed } = act;
    const held = heldBy(act);
    if (!held.ok) return held.refusal;
    const found = findOperands(act, tending.toolId, tending.targetId);
    if (!found.ok) return refused(found);
    const settled = decideVisitorTending(
      { ...act.policy, ...(installed.facts && { facts: installed.facts }) },
      act.behavior.policy,
      current,
      act,
      { ...tending, toolId: found.first, targetId: found.other! },
    );
    if (!settled.ok) return refused(settled);
    const used = createWorldState({ ...settled.state, revision: state.revision + 1n });
    // A meal changes the eater's needs as the world's own events tell it.
    const lifecycle = causedEvents(act, used, settled.events);
    const next = lifecycle.reduce(reduceWorldEvent, used);
    const payload = {
      ...settled.transition,
      revision: used.revision.toString(),
      simulationTime: used.simulationTime.toString(),
    };
    const append = act.append(VISITOR_USE, payload, {
      simulationTime: next.simulationTime,
      settlement: { ...settling(act), action: { kind: "use", after: next } },
      lifecycle,
      changed: next,
      remaining: act.locked.document.schedules,
    });
    const { targetId } = settled.transition;
    return withPerceptions(act, append, next, (perceivers, options) =>
      perceiveVisitorUse(
        next,
        { eventId: append.events[0]!.eventId, commandId, targetId, spaceId },
        perceivers,
        options,
      ),
    );
  },
};
