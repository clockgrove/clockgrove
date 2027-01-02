import type { SpaceId } from "@clockgrove/contracts";
import { createWorldState, type WorldState } from "@clockgrove/domain";
import {
  actingHolder,
  afterFastening,
  barRoles,
  consentDenial,
  decideFastening,
  type FasteningAct,
  type FasteningChange,
  FORCING_RANGE,
  fasteningOptions,
  fasteningSense,
  heardVisitorSound,
  isAsh,
  livingDoor,
  thingFasteningHold,
  usableFact,
  VISITOR_SOUNDS,
  validSpeechText,
  visitorActHidden,
  visitorDark,
  visitorSoundReach,
} from "@clockgrove/kernel";
import { computePayloadHash } from "../../journal-verification.js";
import { PartitionStateIntegrityError } from "../../partition-state.js";
import { heldBy, refused, settling } from "../act.js";
import { withoutConfirmation } from "../confirming.js";
import { forcedEntry, perceiveDeeds } from "../deeds.js";
import type { VisitorFamily } from "../family.js";
import { actThing, type Work, witnessedWork, work } from "../handling.js";
import { handsMap, moveThing } from "../mobility.js";
import { already, offer, offersFrom, type VisitorOffer } from "../offers.js";
import { holdsOnly, joined, textsIn } from "../reading.js";
import { tooTired, worked } from "../working.js";

export const VISITOR_FASTENING = "visitor.fastening";
declare module "../family.js" {
  interface VisitorFamilies {
    fastening: { fastening: FasteningAct };
  }
}
export interface FasteningPayload extends FasteningChange {
  readonly work?: Work;
  readonly targetId?: string;
  readonly entry?: ReturnType<typeof forcedEntry>;
  readonly outcome: string;
  readonly revision: string;
  readonly simulationTime: string;
}
function replay(state: WorldState, payload: unknown) {
  const record = payload as FasteningPayload;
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
  commands: ["visitor.bar", "visitor.fasten", "visitor.unfasten", "visitor.force", "visitor.brace"],
  events: [VISITOR_FASTENING],
  perceived: true,
  decode({ type, payload }) {
    const { target, objectId, exit, toolId, targetId } = payload;
    const kind = type.slice("visitor.".length);
    if (
      kind === "bar" &&
      typeof objectId === "string" &&
      typeof targetId === "string" &&
      holdsOnly(withoutConfirmation(payload), "objectId", "targetId")
    )
      return joined({ fastening: { kind, objectId, targetId } });
    if (
      kind === "brace" &&
      typeof objectId === "string" &&
      typeof exit === "string" &&
      holdsOnly(withoutConfirmation(payload), "objectId", "exit")
    )
      return joined({ fastening: { kind, objectId, exit } });
    if (typeof target !== "string") return;
    if (kind === "fasten" && validSpeechText(payload.word) && holdsOnly(payload, "target", "word"))
      return joined({ fastening: { kind, target, word: payload.word } });
    if (kind === "force" && typeof toolId === "string" && holdsOnly(payload, "target", "toolId"))
      return joined({ fastening: { kind, target, toolId } });
    if (
      (kind === "fasten" || kind === "unfasten" || kind === "force") &&
      holdsOnly(payload, "target")
    )
      return joined({ fastening: { kind, target } });
    return;
  },
  reads({ type, payload }, { anchor, policy, world }) {
    if ((type === "visitor.brace" || type === "visitor.bar") && world.structure) return undefined;
    const spaces =
      anchor && type === "visitor.force"
        ? ([
            ...visitorSoundReach(policy, world.commons, anchor, FORCING_RANGE, world).keys(),
          ] as SpaceId[])
        : [];
    // A far brace can belong to someone in a room outside sound range on a one-way map.
    const named = new Set(textsIn(payload));
    for (const brace of world.fastenings?.braces ?? []) named.add(brace.objectId);
    return { named, spaces };
  },
  offers: offersFrom(({ act, policy, spaceId, state, things, exits, words }) => {
    const offers: VisitorOffer[] = [];
    const add = (act: FasteningAct, says: string) => {
      const { kind, ...payload } = act;
      offers.push(offer(act, says, "visitor." + kind, payload));
    };
    things = things.filter((thing) => !isAsh(state, thing.objectId));
    const held = things.filter((thing) => thing.held);
    const map = handsMap(act.installed);
    const carriers = policy.carrying
      ? things.filter(
          (thing) =>
            thing.loose && !thing.held && usableFact(state, map, thing.objectId, "propulsion"),
        )
      : [];
    const lit = !visitorDark(policy, spaceId, state, act.senses);
    const sensing = fasteningSense(map, lit);
    if (sensing) {
      const roles = things
        .filter((thing) => thing.loose && !consentDenial(map, state, act, [thing.objectId]))
        .map((thing) => ({ thing, roles: barRoles(map, state, thing.entity, thing.held) }));
      const targets = roles.filter((r) => r.roles?.target);
      for (const { thing: board, roles: role } of roles) {
        if (!role?.board) continue;
        for (const { thing: target } of targets)
          if (target.objectId !== board.objectId)
            add(
              { kind: "bar", objectId: board.id, targetId: target.id },
              `bar ${target.name} with ${board.name}`,
            );
      }
    }
    const tired = tooTired(act, actingHolder(act));
    const list = (
      target: string,
      name: string,
      hold: ReturnType<typeof livingDoor> | ReturnType<typeof thingFasteningHold>,
    ) => {
      for (const { action, tool } of fasteningOptions(
        map,
        act.current,
        act,
        target,
        hold,
        lit,
        held,
      )) {
        if (action.kind === "force" && tired) continue;
        add(action, tool ? `pry ${name} with ${tool.name}` : action.kind + " " + name);
        // By touch both attempts are already listed, without disclosing the hold.
        if (words && sensing === "sight" && action.kind !== "force") {
          const open = action.kind === "fasten";
          const kind = open ? "unfasten" : "fasten";
          const opening = open && decideFastening(map, act.current, act, { kind, target });
          if (opening && opening.ok) continue;
          offers.push(
            already(
              { kind, target },
              `${open ? "open or unlock" : "close or lock"} ${name}`,
              "visitor." + kind,
              opening ? opening.reason : "It is already fastened.",
            ),
          );
        }
      }
    };
    for (const { name } of exits) {
      list(name, "the way " + name, livingDoor(policy, state, spaceId, name));
      for (const thing of carriers)
        add(
          { kind: "brace", objectId: thing.id, exit: name },
          `tip ${thing.name} across the way ${name}`,
        );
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
        thingFasteningHold(policy.fastenings ?? [], state.fastenings ?? {}, item.objectId, state),
      );
    return offers;
  }),
  run(act, { fastening }) {
    const held = heldBy(act);
    if (!held.ok) return held.refusal;
    const { policy, state, current, installed, spaceId, personaId } = act;
    const decision = decideFastening(
      { ...policy, ...(installed.facts && { facts: installed.facts }) },
      current,
      act,
      fastening,
      {
        roles: act.request.authorityDecision.inputs.roles,
        spaceDefinitions: installed.spaceDefinitions ?? [],
      },
    );
    if (!decision.ok) return refused(decision);
    const person = actingHolder(act);
    const force = fastening.kind === "force";
    const exertion = force || fastening.kind === "brace" || fastening.kind === "bar";
    const tired = exertion && tooTired(act, person);
    if (tired) return tired;
    const acting = exertion ? worked(act, person) : act;
    if (decision.dropBar)
      return moveThing(
        acting,
        held,
        { kind: "drop", objectId: decision.dropBar.objectId },
        { barTarget: decision.dropBar.targetId },
      );
    if (decision.brace)
      return moveThing(
        acting,
        held,
        { kind: "drop", objectId: decision.brace.objectId },
        {
          bracedAt: decision.brace.exit,
          ...(decision.brace.support && { support: decision.brace.support }),
        },
      );
    const payload: FasteningPayload = {
      ...("targetId" in decision && decision.targetId && { targetId: decision.targetId }),
      ...decision.change,
      ...("latch" in decision.change &&
        decision.change.latch?.condition === "broken" &&
        act.perception?.policy.deeds && { forceEvent: act.eventId }),
      outcome: decision.outcome,
      revision: (state.revision + 1n).toString(),
      simulationTime: state.simulationTime.toString(),
    };
    const next = replay(state, payload);
    const entry =
      payload.latch?.condition === "broken" && force
        ? forcedEntry({ ...act, after: next }, payload.latch.id)
        : undefined;
    const on = policy.fastenings?.find((item) => item.id === payload.latch?.id)?.on;
    const id =
      payload.targetId ??
      payload.bar?.targetId ??
      (on && "entityId" in on ? on.entityId : undefined);
    const way = payload.tipped?.exit ?? payload.exit ?? (on && "exit" in on ? on.exit : undefined);
    const verb =
      fastening.kind === "fasten"
        ? "fastened"
        : fastening.kind === "unfasten"
          ? "unfastened"
          : force
            ? payload.outcome === "held"
              ? "tried to force"
              : "forced open"
            : payload.bar
              ? "barred"
              : "tipped";
    const observed = work(
      act,
      verb,
      id,
      payload.toolId ?? payload.bar?.objectId ?? payload.tipped?.objectId,
      way && `the way ${way}`,
    );
    const append = acting.append(
      VISITOR_FASTENING,
      { ...payload, ...observed, ...(entry && { entry }) },
      {
        changed: next,
        settlement: { ...settling(act), action: { kind: "use", after: next } },
        receipt: {
          fastening: payload.outcome,
          actText: `You ${verb} ${id ? actThing(act, id) : "the way " + way}.`,
          ...("explanation" in decision &&
            decision.explanation && { fasteningReason: decision.explanation }),
        },
        ...(force && {
          sound: {
            kind: "noise" as const,
            forcing: true,
            // A crash can reach a listener on a different feed page from the handling.
            doorTarget: fastening.target,
            spaceId,
            carries: FORCING_RANGE,
            lengthMs: VISITOR_SOUNDS.noise.lengthMs,
            ...heardVisitorSound(
              "noise",
              {
                state,
                spaceId,
                personaId,
                dark: visitorActHidden(state, spaceId, act, policy, act.senses),
                map: policy,
                perceivers: act.perception?.policy,
              },
              FORCING_RANGE,
            ),
          },
        }),
      },
    );
    return act.perceiveEvents(append);
  },
  replay: { [VISITOR_FASTENING]: replay },
  recover(event) {
    const { entry, work } = event.payload as FasteningPayload;
    if (!entry) return witnessedWork(event);
    const { deed, targetId, spaceId } = entry;
    return perceiveDeeds(
      event,
      { ...(work && { handling: work.handling }), deeds: [deed] },
      { type: VISITOR_FASTENING, targetId, spaceId },
    );
  },
  receipt: fasteningReceipt,
};

/** Neither the lock id nor the objects behind a door belong in the public answer. */
export function fasteningReceipt(record: import("../../journal-reader.js").StoredEvent) {
  const payload = { outcome: (record.payload as FasteningPayload).outcome };
  return { ...record, payload, payloadHash: computePayloadHash(payload) };
}
