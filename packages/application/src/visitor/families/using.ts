import { decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import { createWorldState, type WorldState } from "@clockgrove/domain";
import {
  decideVisitorUse,
  perceiveVisitorUse,
  type RecordedUse,
  replayVisitorUse,
} from "@clockgrove/kernel";
import { PartitionStateIntegrityError } from "../../partition-state.js";
import { heldBy, refused, settling, withPerceptions } from "../act.js";
import { confirmationOf, confirming } from "../confirming.js";
import { deedOfUse, perceiveDeeds, type RecordedDeed } from "../deeds.js";
import { VISITOR_USE } from "../events.js";
import type { PerceiveRecorded, RecordedVisitorEvent, VisitorFamily } from "../family.js";
import { findOperands } from "../finding.js";
import { offer } from "../offers.js";
import { joined, textsIn } from "../reading.js";

type ObjectUse = Parameters<typeof decideVisitorUse>[3];

declare module "../family.js" {
  interface VisitorFamilies {
    using: { readonly objectUse: ObjectUse; readonly confirmCommandId?: string };
  }
}

export type VisitorUsePayload = RecordedUse & {
  /** The character that did it because the visitor asked; absent, the visitor did. */
  readonly asked?: ObjectId;
  readonly confirmed?: true;
  readonly deed?: RecordedDeed;
  readonly revision: string;
  readonly simulationTime: string;
};

export function replayRecordedUse(state: WorldState, payload: unknown): WorldState {
  const use = payload as VisitorUsePayload;
  if (
    use.revision !== (state.revision + 1n).toString() ||
    BigInt(use.simulationTime) < state.simulationTime
  )
    throw new PartitionStateIntegrityError("revision-mismatch");
  return createWorldState({
    ...replayVisitorUse(state, use),
    revision: state.revision + 1n,
    simulationTime: BigInt(use.simulationTime) as WorldState["simulationTime"],
  });
}

function perceived(event: Omit<RecordedVisitorEvent, "type">): PerceiveRecorded {
  const { eventId, commandId } = event;
  const { targetId, spaceId, deed } = event.payload as VisitorUsePayload;
  if (deed) return perceiveDeeds(event, [deed], { targetId, spaceId });
  return (state, policy, options) =>
    perceiveVisitorUse(state, { commandId, eventId, targetId, spaceId }, policy, options);
}

export const usingFamily: VisitorFamily<"using"> = {
  id: "using",
  commands: [VISITOR_USE],
  events: [VISITOR_USE],
  perceived: true,
  decode({ payload }) {
    const confirmation = confirmationOf(payload);
    const { use } = payload;
    if (
      Object.keys(payload).length !== (confirmation ? 5 : 4) ||
      !("toolId" in payload) ||
      !("targetId" in payload) ||
      typeof use !== "string"
    )
      return undefined;
    const objectUse = {
      toolId: decodeOpaqueId(payload.toolId, "ObjectId"),
      targetId: decodeOpaqueId(payload.targetId, "ObjectId"),
      use,
    };
    return joined({ objectUse, ...confirmation });
  },
  offers: ({ things }) =>
    things.flatMap((tool) =>
      (tool.item.toolUses ?? []).flatMap((use) =>
        things.flatMap((target) =>
          target === tool || !target.item.targetUses?.includes(use)
            ? []
            : [
                offer(
                  { kind: "use", toolId: tool.id, targetId: target.id, use },
                  `${use} ${target.name} with ${tool.name}`,
                  VISITOR_USE,
                  { toolId: tool.id, targetId: target.id, use },
                ),
              ],
        ),
      ),
    ),
  reads: ({ payload }) => ({ named: textsIn(payload) }),
  run(act, { objectUse, confirmCommandId }) {
    const { policy, current, state, commandId } = act;
    const held = heldBy(act);
    if (!held.ok) return held.refusal;
    const found = findOperands(act, objectUse.toolId, objectUse.targetId);
    if (!found.ok) return refused(found);
    const action = { ...objectUse, toolId: found.first, targetId: found.other! };
    const confirm = confirming(act, objectUse, confirmCommandId !== undefined);
    if (!confirm.matches()) return confirm.mismatch();
    const settled = decideVisitorUse(policy, current, act, action, act.eventId);
    if (!settled.ok) return refused(settled);
    const { personaId: _persona, ...facts } = settled.transition;
    const warned = confirm.warning(facts.targetId, facts.condition, { use: objectUse.use });
    if (warned) return warned;
    const next = createWorldState({ ...settled.state, revision: state.revision + 1n });
    const deed = deedOfUse(act, facts);
    const payload: VisitorUsePayload = {
      ...(deed && { deed }),
      ...(confirmCommandId !== undefined && { confirmed: true }),
      ...facts,
      revision: next.revision.toString(),
      simulationTime: next.simulationTime.toString(),
    };
    const append = act.append(VISITOR_USE, payload, {
      simulationTime: next.simulationTime,
      settlement: { ...settling(act), action: { kind: "use", after: next } },
      changed: next,
    });
    const recorded = { payload, eventId: append.events[0]!.eventId, commandId };
    return withPerceptions(
      act,
      append,
      next,
      (perceivers, options) =>
        perceived({ ...recorded, attribution: act.attribution })(next, perceivers, options) ?? [],
    );
  },
  replay: { [VISITOR_USE]: replayRecordedUse },
  recover: perceived,
};
