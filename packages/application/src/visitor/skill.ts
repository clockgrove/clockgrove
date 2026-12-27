import { findEntity, type TestedAct } from "@clockgrove/domain";
import { canonicalSerialize, decideTry } from "@clockgrove/kernel";
import { refused, type VisitorAct } from "./act.js";
import type { JudgedAct } from "./family.js";
import { isRecord } from "./reading.js";

export const notYours = () => ({
  ...refused({
    code: "skill-not-yours",
    reason: "A test of skill cannot take or change what another player holds.",
  }),
  visitorDenial: "policy-denied",
});

/** The judged effect can reach beyond the named target, for example through breakage. */
export function takesFromAnother(act: VisitorAct, { record }: JudgedAct) {
  const after = record.changed ?? record.movement?.next;
  if (!after) return false;
  const protectedIds = new Set<string>();
  const protect = ({ objectId, holder }: VisitorAct["current"]["possessions"][number]) => {
    if (holder.kind === "persona" && holder.personaId !== act.personaId) protectedIds.add(objectId);
  };
  for (const held of act.current.possessions) protect(held);
  const children = new Map<string, string[]>();
  for (const { objectId, heldBy, containment } of act.state.entities) {
    if (heldBy) protect({ objectId, holder: heldBy });
    if (containment?.containerId) {
      const list = children.get(containment.containerId) ?? [];
      list.push(objectId);
      children.set(containment.containerId, list);
    }
  }
  if (!protectedIds.size) return false;
  for (const id of protectedIds)
    for (const child of children.get(id) ?? []) protectedIds.add(child);
  const held = (state: typeof after) =>
    state.entities.filter(
      (e) =>
        protectedIds.has(e.objectId) ||
        (e.containment?.containerId && protectedIds.has(e.containment.containerId)),
    );
  return canonicalSerialize(held(act.state)) !== canonicalSerialize(held(after));
}

/** Check only a resolved target here, in a game this player can actually try.
 * A thing elsewhere still gets the ordinary reach refusal, never a clue about its holder. */
export function heldSkillTarget(act: VisitorAct, done: TestedAct) {
  const { games } = act.state;
  if (
    !games?.open.length ||
    act.locked.physicalBranch ||
    !act.policy.games?.some((game) => game.tests?.length)
  )
    return;
  const target =
    "targetId" in done ? done.targetId : "objectId" in done ? done.objectId : undefined;
  if (!target) return;
  const thing = findEntity(act.state.entities, target);
  if (!thing || thing.spaceId !== act.spaceId) return;
  const holder =
    act.current.possessions.find((held) => held.objectId === target)?.holder ?? thing.heldBy;
  if (holder?.kind !== "persona" || holder.personaId === act.personaId) return;
  const { type, payload } = act.request.command;
  for (const { gameId } of games.open) {
    if (type === "visitor.try" && (!isRecord(payload) || payload.gameId !== gameId)) continue;
    if (decideTry(act.policy.games, games, act, { gameId, result: "fair" }, () => ({ done })).ok)
      return notYours();
  }
  return undefined;
}
