import { createWorldState, personaHolder, type WorldState } from "@clockgrove/domain";
import {
  afterFastening,
  decideFastening,
  type FasteningAct,
  type FasteningChange,
  FORCING_RANGE,
  heardVisitorSound,
  livingDoor,
  thingFasteningHold,
  VISITOR_SOUNDS,
  visitorDark,
} from "@clockgrove/kernel";
import { computePayloadHash } from "../../journal-verification.js";
import { PartitionStateIntegrityError } from "../../partition-state.js";
import { heldBy, refused, settling } from "../act.js";
import type { VisitorFamily } from "../family.js";
import { moveThing } from "../mobility.js";
import { offer, type VisitorOffer } from "../offers.js";
import { holdsOnly, joined } from "../reading.js";
import { tooTired, worked } from "../working.js";

const event = "visitor.fastening";
declare module "../family.js" {
  interface VisitorFamilies {
    fastening: { fastening: FasteningAct };
  }
}
interface Recorded extends FasteningChange {
  readonly outcome: string;
  readonly revision: string;
  readonly simulationTime: string;
}
function replay(state: WorldState, payload: unknown) {
  const record = payload as Recorded;
  if (
    record.revision !== (state.revision + 1n).toString() ||
    BigInt(record.simulationTime) < state.simulationTime
  )
    throw new PartitionStateIntegrityError("revision-mismatch");
  return createWorldState({
    ...afterFastening(state, record),
    revision: state.revision + 1n,
    simulationTime: BigInt(record.simulationTime) as WorldState["simulationTime"],
  });
}

export const fasteningFamily: VisitorFamily<"fastening"> = {
  id: "fastening",
  commands: ["visitor.fasten", "visitor.unfasten", "visitor.force", "visitor.brace"],
  events: [event],
  perceived: true,
  decode({ type, payload }) {
    const { target, objectId, exit, toolId } = payload;
    const kind = type.slice("visitor.".length);
    if (
      kind === "brace" &&
      typeof objectId === "string" &&
      typeof exit === "string" &&
      holdsOnly(payload, "objectId", "exit")
    )
      return joined({ fastening: { kind, objectId, exit } });
    if (typeof target !== "string") return;
    if (kind === "force" && typeof toolId === "string" && holdsOnly(payload, "target", "toolId"))
      return joined({ fastening: { kind, target, toolId } });
    if (
      (kind === "fasten" || kind === "unfasten" || kind === "force") &&
      holdsOnly(payload, "target")
    )
      return joined({ fastening: { kind, target } });
    return;
  },
  offers({ policy, spaceId, state, things, exits }) {
    const offers: VisitorOffer[] = [];
    const add = (act: FasteningAct, says: string) => {
      const { kind, ...payload } = act;
      offers.push(offer(act, says, "visitor." + kind, payload));
    };
    const held = things.filter((thing) => thing.held);
    const list = (
      target: string,
      name: string,
      hold: ReturnType<typeof livingDoor> | ReturnType<typeof thingFasteningHold>,
    ) => {
      if (!hold) return;
      if (hold.condition === "fastened") add({ kind: "unfasten", target }, "unfasten " + name);
      if (hold.condition === "open") add({ kind: "fasten", target }, "fasten " + name);
      if (hold.condition === "fastened" || hold.far.length) {
        add({ kind: "force", target }, "force " + name);
        for (const tool of held)
          if (tool.item.toolUses?.includes("pry"))
            add({ kind: "force", target, toolId: tool.id }, `pry ${name} with ${tool.name}`);
      }
    };
    for (const { name } of exits) {
      list(name, "the way " + name, livingDoor(policy, state, spaceId, name));
      for (const thing of held)
        add(
          { kind: "brace", objectId: thing.id, exit: name },
          `brace the way ${name} with ${thing.name}`,
        );
    }
    for (const item of things)
      list(
        item.id,
        item.name,
        thingFasteningHold(policy.fastenings ?? [], state.fastenings ?? {}, item.objectId),
      );
    return offers;
  },
  run(act, { fastening }) {
    const held = heldBy(act);
    if (!held.ok) return held.refusal;
    const { policy, state, current, installed, spaceId, personaId } = act;
    const decision = decideFastening(
      { ...policy, ...(installed.facts && { facts: installed.facts }) },
      current,
      act,
      fastening,
    );
    if (!decision.ok) return refused(decision);
    const person = personaHolder(personaId);
    const force = fastening.kind === "force";
    const work = force || decision.brace !== undefined;
    const tired = work && tooTired(act, person);
    if (tired) return tired;
    const acting = work ? worked(act, person) : act;
    if (decision.brace)
      return moveThing(
        acting,
        held,
        { kind: "drop", objectId: decision.brace.objectId },
        decision.brace.exit,
      );
    const payload: Recorded = {
      ...decision.change,
      outcome: decision.outcome,
      revision: (state.revision + 1n).toString(),
      simulationTime: state.simulationTime.toString(),
    };
    const next = replay(state, payload);
    const append = acting.append(event, payload, {
      changed: next,
      settlement: { ...settling(act), action: { kind: "use", after: next } },
      receipt: { fastening: payload.outcome },
      ...(force && {
        sound: {
          kind: "noise" as const,
          spaceId,
          carries: FORCING_RANGE,
          lengthMs: VISITOR_SOUNDS.noise.lengthMs,
          ...heardVisitorSound(
            "noise",
            {
              state,
              spaceId,
              personaId,
              dark: visitorDark(policy, spaceId, state, act.senses),
              map: policy,
              perceivers: act.perception?.policy,
            },
            FORCING_RANGE,
          ),
        },
      }),
    });
    return act.perceiveEvents(next, append);
  },
  replay: { [event]: replay },
  receipt(record) {
    const payload = { outcome: (record.payload as Recorded).outcome };
    return { ...record, payload, payloadHash: computePayloadHash(payload) };
  },
};
