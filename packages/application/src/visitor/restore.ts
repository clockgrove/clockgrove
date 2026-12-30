import {
  decodeCanonicalNode,
  decodeOpaqueId,
  encodeCanonicalNode,
  type ObjectId,
  sentenceName,
} from "@clockgrove/contracts";
import { createWorldState, samePerson, type WorldState } from "@clockgrove/domain";
import {
  decideRestore,
  knownVisitorItem,
  type RestoreEffect,
  replayRestore,
  restoreTargets,
  visitorFactRecord,
  visitorInView,
  visitorItemById,
} from "@clockgrove/kernel";
import { heldBy, refused, settling, type VisitorAct } from "./act.js";
import { confirming } from "./confirming.js";
import { perceivingUse } from "./deeds.js";
import { VISITOR_USE } from "./events.js";
import { handsMap, settlingGone } from "./mobility.js";

export function applyRestoration(state: WorldState, record: readonly unknown[]) {
  return replayRestore(state, decodeCanonicalNode(record) as RestoreEffect);
}

export function restore(act: VisitorAct, target: ObjectId, confirmation?: string) {
  const { policy, state, spaceId, current } = act;
  if (!act.locked.canRestore || act.standingRoles || policy.allowRestore === false)
    return refused({ code: "policy-denied", reason: "Restoring is not allowed for you here." });
  const held = heldBy(act);
  if (!held.ok) return held.refusal;
  const unavailable = () => ({
    ...refused({ code: "not-lost", reason: "There is nothing here to restore by that name." }),
    visitorDenial: "policy-denied",
  });
  const targets = restoreTargets(policy, current, act, spaceId);
  const choice = targets.get(target);
  if (!choice) return unavailable();
  const { id, loss } = choice;
  const result = decideRestore(
    handsMap(act.installed),
    current,
    act.personaId,
    id,
    act.eventId,
    loss,
    act.locked.restoreElsewhere,
  );
  if (!result.ok) {
    const view = visitorInView(policy, current, act, spaceId);
    const shown = (id: string) => {
      const item = visitorItemById(policy, id);
      return item && knownVisitorItem(policy, act, item);
    };
    const lost = new Map([...targets.values()].map((t) => [String(t.id), sentenceName(t)]));
    const names =
      "supports" in result
        ? result.supports.flatMap((s) => {
            const seen = view?.has(s) && shown(s);
            return lost.get(s) ?? (seen ? sentenceName(seen) : []);
          })
        : [];
    return {
      ...refused({
        code: result.code,
        reason: names.length ? `${result.reason} Check ${names.join(", ")}.` : result.reason,
      }),
      visitorDenial: "policy-denied",
    };
  }
  const { effect } = result;
  const help = state.games?.open.some(
    (open) =>
      policy.games?.some((game) => game.id === open.game && game.restoreCountsAsHelp) &&
      open.players.some((player) => samePerson(player, act)),
  );
  const confirm = confirming(
    act,
    { restore: target, id, from: effect.from, ...(effect.lostAt && { loss: effect.lostAt }) },
    confirmation !== undefined,
  );
  if (!confirm.matches()) return confirm.mismatch();
  if (!confirmation) {
    const change =
      effect.from === "broken" && !loss
        ? "be as it was before it broke"
        : effect.from === "broken"
          ? `return where it broke${effect.thing.containment?.containerId ? " in its holder" : " on the ground"}. Remaining pieces will disappear, including carried ones. Used material stays used`
          : effect.from === "ash"
            ? effect.thing.damage?.step === "whole" &&
              !effect.thing.useCondition?.mark &&
              !visitorFactRecord(act.installed, id, "condition")?.secret
              ? "come back whole, cold, dry and empty"
              : "come back as it was before it burned, but cold, dry and empty"
            : "stand again at its original site";
    return confirm.warn(
      `${sentenceName(choice, true)} will ${change}.${help ? " This counts as help in your game." : ""}`,
    );
  }
  const next = createWorldState({ ...result.state, revision: state.revision + 1n });
  const append = act.append(
    VISITOR_USE,
    {
      restoration: encodeCanonicalNode(effect),
      use: "restore",
      targetId: id,
      spaceId: effect.thing.spaceId,
      personaId: act.personaId,
      confirmed: true,
      revision: String(next.revision),
      simulationTime: String(next.simulationTime),
    },
    {
      ...settlingGone(act, next),
      ...(effect.lostAt && { causationId: decodeOpaqueId(effect.lostAt, "CausationId") }),
      settlement: { ...settling(act), action: { kind: "use", after: next } },
    },
  );
  return perceivingUse(act, append, next);
}
