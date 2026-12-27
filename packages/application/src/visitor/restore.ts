import {
  decodeCanonicalNode,
  decodeOpaqueId,
  encodeCanonicalNode,
  type ObjectId,
} from "@clockgrove/contracts";
import { createWorldState, findEntity, samePerson, type WorldState } from "@clockgrove/domain";
import {
  decideRestore,
  knownVisitorItem,
  type RestoreEffect,
  replayRestore,
  visitorBodySenses,
  visitorDark,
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
  if (
    !visitorBodySenses(policy).includes("sight") ||
    visitorDark(policy, spaceId, state, act.senses)
  )
    return unavailable();
  const view = visitorInView(policy, current, act, spaceId);
  const shown = (id: string) => {
    const item = visitorItemById(policy, id);
    return item && knownVisitorItem(policy, act, item);
  };
  // A lost unit can be named by the group it came from, or by a surviving piece.
  const named = (id: string) => shown(id)?.id === target;
  const visible = [...(view?.keys() ?? [])].filter(named);
  const loss = state.breaks?.findLast(
    (b) =>
      b.thing.spaceId === spaceId &&
      (named(b.source) || visible.some((id) => b.pieces.includes(id as ObjectId))),
  );
  const id =
    loss?.thing.objectId ??
    (visible.length === 1 ? findEntity(state.entities, visible[0]!)?.objectId : undefined);
  if (!id) return unavailable();
  const result = decideRestore(
    handsMap(act.installed),
    current,
    act.personaId,
    id,
    act.eventId,
    loss,
  );
  if (!result.ok) {
    const names =
      "supports" in result
        ? result.supports.flatMap((s) => (view?.has(s) ? (shown(s)?.name ?? []) : []))
        : [];
    return {
      ...refused({ code: result.code, reason: [result.reason, ...names].join(" ") }),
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
      effect.from === "broken"
        ? `return where it broke${effect.thing.containment?.containerId ? " in its holder" : " on the ground"}. Remaining pieces will disappear, including carried ones. Used material stays used`
        : effect.from === "ash"
          ? "come back whole, cold, dry and empty"
          : "stand again at its original site";
    return confirm.warn(
      `${shown(loss?.source ?? id)?.name ?? "The thing"} will ${change}.${help ? " This counts as help in your game." : ""}`,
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
