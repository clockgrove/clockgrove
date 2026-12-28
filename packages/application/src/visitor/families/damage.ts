import { decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import { createWorldState, isCharacter } from "@clockgrove/domain";
import {
  actingHolder,
  type DamageAct,
  decideDamage,
  mendingMaterials,
  perceiveDamage,
  recordDiscovery,
  substance,
  visitorBodySenses,
  visitorDark,
} from "@clockgrove/kernel";
import { PartitionStateIntegrityError } from "../../partition-state.js";
import { heldBy, refused, settling, type VisitorAct } from "../act.js";
import { confirmationOf, confirming } from "../confirming.js";
import {
  applyDamage,
  beforeDamage,
  type DamageNotice,
  damageNotices,
  damageReceipt,
  recordedDamage,
  witnessedInjuries,
} from "../damage.js";
import { VISITOR_USE } from "../events.js";
import type { PerceiveRecorded, VisitorFamily } from "../family.js";
import { findOperands } from "../finding.js";
import { witnessedWork, work } from "../handling.js";
import { damageContact, handsMap, settlingGone } from "../mobility.js";
import { offer } from "../offers.js";
import { decodeAction, holdsOnly, joined } from "../reading.js";
import { applyRestoration, restore } from "../restore.js";
import { completedService, replayWage } from "../service.js";
import { tooTired, worked } from "../working.js";

export { beforeDamage, type DamageNotice, damageReceipt } from "../damage.js";

type Strike = Extract<DamageAct, { toolId: ObjectId }>;

declare module "../family.js" {
  interface VisitorFamilies {
    damage:
      | { readonly restore: ObjectId; readonly confirmCommandId?: string }
      | { readonly damage: Strike; readonly confirmCommandId?: string };
  }
}
interface Recorded {
  readonly personaId?: string;
  readonly use?: string;
  readonly restoration?: readonly unknown[];
  readonly damage?: readonly unknown[];
  readonly notice?: DamageNotice;
  readonly simulationTime: string;
  readonly revision: string;
}

function damageVisitor(
  act: VisitorAct,
  presentPersonas: NonNullable<VisitorAct["locked"]["holdings"]>["presentPersonas"],
) {
  return {
    ...act,
    ...damageContact(act),
    roles: act.standingRoles ?? act.request.authorityDecision.inputs.roles,
    presentPersonas,
  };
}

export const damageFamily: VisitorFamily<"damage"> = {
  id: "damage",
  order: -1,
  commands: [VISITOR_USE],
  events: [VISITOR_USE],
  perceived: true,
  receipt: damageReceipt,
  decode({ payload, installed }) {
    const { confirmCommandId: _, ...rest } = payload;
    if (!holdsOnly(rest, "action")) return;
    const back = decodeAction<{ kind: "restore"; targetId: ObjectId }>(
      { restore: ["targetId"] },
      rest.action,
      (_, v) => !!decodeOpaqueId(v, "ObjectId"),
    );
    if (back) return joined({ restore: back.targetId, ...confirmationOf(payload) });
    const damage = decodeAction<Strike>(
      {
        strike: ["toolId", "targetId"],
        hit: ["toolId", "targetId"],
        mend: ["toolId", "targetId", "materialId"],
      },
      rest.action,
      (field, value) =>
        !!decodeOpaqueId(
          value,
          field === "targetId" && (rest.action as Strike).kind === "strike"
            ? "WorldPersonaId"
            : "ObjectId",
        ),
    );
    if (damage?.kind === "strike" && !installed.policy.playerNeeds?.harmSteps?.blow) return;
    return damage && joined({ damage, ...confirmationOf(payload) });
  },
  offers({ things, act, people }) {
    const map = handsMap(act.installed);
    const solid = things.filter(
      ({ objectId, entity }) =>
        !act.state.elements?.things[objectId]?.ash && substance(map, entity),
    );
    const visitor = damageVisitor(act, act.locked.holdings?.presentPersonas ?? []);
    const tired = tooTired(act, personaHolder(act.personaId));
    const steps = map.playerNeeds?.harmSteps;
    const targets =
      steps?.residents && steps.blow
        ? [...solid, ...things.filter((t) => isCharacter(t.entity) && !solid.includes(t))]
        : solid;
    const blows =
      steps?.blow &&
      visitorBodySenses(map).includes("sight") &&
      !visitorDark(map, act.spaceId, act.state, act.senses)
        ? solid
            .filter((t) => t.held)
            .flatMap((tool) =>
              people.flatMap((target) => {
                if (target.id === act.personaId) return [];
                const action = { kind: "strike", toolId: tool.id, targetId: target.id };
                return [
                  offer(action, `hit ${target.name} with ${tool.name}`, VISITOR_USE, { action }),
                ];
              }),
            )
        : [];
    return [
      ...blows,
      ...solid
        .filter((t) => t.held)
        .flatMap((tool) =>
          targets.flatMap((target) => {
            if (tool === target) return [];
            const ids = { toolId: tool.id, targetId: target.id };
            const hit = { kind: "hit", ...ids };
            const offers = [
              offer(hit, `hit ${target.name} with ${tool.name}`, VISITOR_USE, { action: hit }),
            ];
            if (tired) return offers;
            const materials = [];
            for (const stuff of mendingMaterials(map, tool.entity, target.entity, solid)) {
              const action = {
                kind: "mend",
                toolId: tool.objectId,
                targetId: target.objectId,
                materialId: stuff.objectId,
              } as const;
              if (decideDamage(map, act.current, visitor, action, act.eventId).ok)
                materials.push({
                  value: stuff.id,
                  says: stuff.name,
                  tells: `using ${stuff.name}`,
                  gives: { materialId: stuff.id },
                });
            }
            if (materials.length) {
              const mend = { kind: "mend", ...ids };
              offers.push(
                offer(
                  mend,
                  `mend ${target.name} with ${tool.name}`,
                  VISITOR_USE,
                  { action: mend },
                  {
                    materialId: {
                      kind: "one",
                      says: "what to mend it with",
                      needed: true,
                      of: materials,
                    },
                  },
                ),
              );
            }
            return offers;
          }),
        ),
    ];
  },
  run(act, input) {
    if ("restore" in input) return restore(act, input.restore, input.confirmCommandId);
    const { damage, confirmCommandId } = input;
    const held = heldBy(act);
    if (!held.ok) return held.refusal;
    const ids = findOperands(
      act,
      damage.toolId,
      damage.kind === "strike" ? undefined : damage.targetId,
    );
    if (!ids.ok) return refused(ids);
    const toolId = ids.first,
      targetId = ids.other!;
    let action: Strike =
      damage.kind === "strike" ? { ...damage, toolId } : { kind: "hit", toolId, targetId };
    if (damage.kind === "mend") {
      const material = findOperands(act, damage.materialId);
      if (!material.ok) return refused(material);
      action = { kind: "mend", toolId, targetId, materialId: material.first };
    }
    const confirm = confirming(act, damage, confirmCommandId !== undefined);

    const person = actingHolder(act);
    const tired = tooTired(act, person);
    if (tired) return tired;
    const map = handsMap(act.installed);
    const result = decideDamage(
      map,
      act.current,
      damageVisitor(act, held.holdings.presentPersonas),
      action,
      act.eventId,
    );
    if (!result.ok) return refused(result);
    const paid =
      action.kind === "mend" ? completedService(act, result.state, "mend", targetId) : undefined;
    if (paid && !paid.ok) return { ...refused(paid), visitorDenial: "policy-denied" };
    const notices = damageNotices(map, act.state, result.state, result.changes, act.senses, act);
    // A held tool can give way even when the target survives the blow.
    const toolBreaks = result.changes.some((c) => c.objectId === toolId && c.to === "broken");
    const broken = result.changes.some((c) => c.objectId === targetId && c.to === "broken");
    const warning = toolBreaks
      ? confirm.warning(toolId, { broken: true }, { use: action.kind }, notices)
      : action.kind === "mend" && action.materialId !== targetId
        ? confirm.warning(action.materialId, { consumed: true }, { use: action.kind }, notices)
        : action.kind === "strike"
          ? confirm.falls(notices)
          : confirm.warning(
              targetId,
              broken ? { broken: true } : undefined,
              { use: action.kind },
              notices,
            );
    if (warning) return warning;
    const next = createWorldState({
      ...(paid?.state ?? result.state),
      revision: act.state.revision + 1n,
    });
    // Resident blows use hit on the wire but have their own injury witnesses.
    const residentBlow =
      action.kind === "hit" &&
      map.playerNeeds?.harmSteps?.blow &&
      isCharacter(act.state.entities.find((entity) => entity.objectId === targetId));
    const payload = {
      ...action,
      ...(action.kind !== "strike" &&
        !residentBlow &&
        work(act, action.kind === "hit" ? "struck" : "mended", targetId, action.toolId)),
      use: action.kind,
      spaceId: act.spaceId,
      personaId: act.personaId,
      ...(paid && "wage" in paid && { wage: paid.wage }),
      damage: recordedDamage(result.effects, act),
      revision: String(next.revision),
      simulationTime: String(next.simulationTime),
      ...(confirmCommandId && { confirmed: true }),
    };
    const append = worked(act, person).append(VISITOR_USE, payload, {
      ...settlingGone(act, next),
      notices,
      settlement: { ...settling(act), action: { kind: "use", after: next } },
    });
    return act.perceiveEvents(append);
  },
  facts: {
    [VISITOR_USE](state, { payload }) {
      const found = (payload as Recorded).notice?.discoveries;
      if (found)
        for (const who of found.witnesses)
          for (const id of found.items) state = recordDiscovery(state, who, id);
      return state;
    },
  },
  replay: {
    [VISITOR_USE](state, payload) {
      const { restoration, damage, notice, revision, simulationTime, use, personaId } =
        payload as Recorded;
      if (notice)
        return notice.cascade ? createWorldState(applyDamage(state, state, notice.cascade)) : state;
      if (!damage && !restoration) return;
      if (revision !== String(state.revision + 1n) || BigInt(simulationTime) < state.simulationTime)
        throw new PartitionStateIntegrityError("revision-mismatch");
      // At its recorded time: a walk it ends stopped where it was then.
      const at = {
        ...state,
        simulationTime: BigInt(simulationTime) as typeof state.simulationTime,
      };
      return createWorldState({
        ...(restoration
          ? applyRestoration(at, restoration)
          : replayWage(
              applyDamage(at, at, damage!),
              payload,
              use === "mend" ? personaId : undefined,
            )),
        revision: state.revision + 1n,
      });
    },
  },
  recover(event) {
    const { damage, notice } = event.payload as Recorded;
    if (notice) {
      const observe: PerceiveRecorded = (state, policy, options) =>
        perceiveDamage(
          beforeDamage(state, notice),
          state,
          notice,
          policy,
          notice.change,
          {
            type: VISITOR_USE,
            eventId: event.eventId,
            commandId: event.commandId,
          },
          options,
        );
      return notice.cascade ? witnessedInjuries(event, notice.cascade, observe) : observe;
    }
    if (damage) return witnessedInjuries(event, damage, witnessedWork(event)) ?? (() => []);
    return undefined;
  },
};
