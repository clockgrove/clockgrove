import { decodeOpaqueId } from "@clockgrove/contracts";
import { createWorldState, isCharacter, reduceWorldEvent } from "@clockgrove/domain";
import {
  decideVisitorTending,
  rested,
  TENDING_USES,
  type TendingUse,
  usableCondition,
} from "@clockgrove/kernel";
import { answeredNo, heldBy, refused, settling, type VisitorAct } from "../act.js";
import { causedEvents } from "../causing.js";
import { confirmationOf, confirming, withoutConfirmation } from "../confirming.js";
import { deedOfTending, perceivingUse } from "../deeds.js";
import { VISITOR_USE } from "../events.js";
import type { VisitorFamily } from "../family.js";
import { findOperands } from "../finding.js";
import { thing as actThing, work } from "../handling.js";
import { offer, offersFrom } from "../offers.js";
import { holdsOnly, joined, textsIn } from "../reading.js";

declare module "../family.js" {
  interface VisitorFamilies {
    tending: {
      readonly tending: Parameters<typeof decideVisitorTending>[4];
      readonly confirmCommandId?: string;
    };
  }
}

const isTending = (use: unknown): use is TendingUse =>
  (TENDING_USES as readonly unknown[]).includes(use);

/** The act as the world's rules decide it, its operands found. */
const judge = (act: VisitorAct, tending: Parameters<typeof decideVisitorTending>[4]) =>
  decideVisitorTending(
    { ...act.policy, ...(act.installed.facts && { facts: act.installed.facts }) },
    act.behavior.policy,
    act.current,
    act,
    tending,
  );

const SAYS: Readonly<Record<TendingUse, (tool: string, who: string) => string>> = {
  show: (tool, who) => `show ${tool} to ${who}`,
  feed: (tool, who) => `feed ${tool} to ${who}`,
  lead: (tool, who) => `put ${who} on ${tool} and lead them`,
  unlead: (tool, who) => `let ${who} off ${tool}`,
  bind: (tool, who) => `bind the wound of ${who} with ${tool}`,
};

/** Showing a held thing to a character or an animal, and feeding, leading or bandaging them. */
export const tendingFamily: VisitorFamily<"tending"> = {
  id: "tending",
  commands: [VISITOR_USE],
  events: [VISITOR_USE],
  perceived: true,
  decode({ payload }) {
    const { use, toolId, targetId } = payload;
    if (!isTending(use) || !holdsOnly(withoutConfirmation(payload), "toolId", "targetId", "use"))
      return undefined;
    return joined({
      ...confirmationOf(payload),
      tending: {
        toolId: decodeOpaqueId(toolId, "ObjectId"),
        targetId: decodeOpaqueId(targetId, "ObjectId"),
        use,
      },
    });
  },
  offers: offersFrom(({ act, things, perceived }) => {
    const matter = new Set(things);
    const characters = perceived.filter(({ entity }) => isCharacter(entity));
    return perceived.flatMap((tool) =>
      characters.flatMap((target) =>
        TENDING_USES.flatMap((use) => {
          if (
            use === "unlead"
              ? usableCondition(act.state, target.entity)?.lead !== tool.objectId
              : !tool.held
          )
            return [];
          if (use !== "show" && use !== "unlead" && (!matter.has(tool) || !matter.has(target)))
            return [];
          const judged = judge(act, { toolId: tool.objectId, targetId: target.objectId, use });
          // Whether to eat or to come is theirs to say, so it may be tried.
          if (!judged.ok && judged.code !== "declined") return [];
          const operands = { toolId: tool.id, targetId: target.id };
          return [
            offer({ kind: use, ...operands }, SAYS[use](tool.name, target.name), VISITOR_USE, {
              ...operands,
              use,
            }),
          ];
        }),
      ),
    );
  }),
  reads: ({ payload }) => ({ named: textsIn(payload) }),
  run(act, { tending, confirmCommandId }) {
    const { state } = act;
    const held = heldBy(act);
    if (!held.ok) return held.refusal;
    const found = findOperands(act, tending.toolId, tending.targetId);
    if (!found.ok) return refused(found);
    const settled = judge(act, { ...tending, toolId: found.first, targetId: found.other! });
    if (!settled.ok) return answeredNo(act, tending.targetId, settled);
    const confirm = confirming(act, tending, confirmCommandId !== undefined);
    if (!confirm.matches()) return confirm.mismatch();
    if (settled.transition.toolCondition?.consumed) {
      const warning = confirm.warning(found.first, settled.transition.toolCondition, {
        use: tending.use,
      });
      if (warning) return warning;
    }
    const used = createWorldState({ ...settled.state, revision: state.revision + 1n });
    // A meal changes the eater's needs as the world's own events tell it.
    const relief =
      tending.use === "feed"
        ? rested(
            act.policy,
            used,
            { kind: "character", objectId: settled.transition.targetId },
            "food",
          )
        : [];
    const lifecycle = causedEvents(act, used, [...settled.events, ...relief]);
    const next = lifecycle.reduce(reduceWorldEvent, used);
    const deed = deedOfTending({ ...act, after: used }, settled.transition);
    const payload = {
      ...(deed && { deed }),
      ...settled.transition,
      ...(confirmCommandId && { confirmed: true }),
      ...work(act, "used", found.other!, found.first),
      revision: used.revision.toString(),
      simulationTime: used.simulationTime.toString(),
    };
    const tool = actThing(act, payload.toolId);
    const target = actThing(act, payload.targetId);
    const actText = {
      show: `You showed ${tool} to ${target}.`,
      feed: `You fed ${tool} to ${target}.`,
      lead: `You led ${target} with ${tool}.`,
      unlead: `You stopped leading ${target}.`,
      bind: `You bound ${target} with ${tool}.`,
    }[tending.use];
    const append = act.append(VISITOR_USE, payload, {
      receipt: { actText },
      simulationTime: next.simulationTime,
      settlement: { ...settling(act), action: { kind: "use", after: next } },
      lifecycle,
      changed: next,
      remaining: act.locked.document.schedules,
    });
    // With a meal's own events after it, each is perceived on the state it left, as a replay does.
    return lifecycle.length ? act.perceiveEvents(append) : perceivingUse(act, append, next);
  },
};
