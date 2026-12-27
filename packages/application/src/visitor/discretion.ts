import { decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import { findEntity, isCharacter, type WorldState } from "@clockgrove/domain";
import {
  characterHere,
  DEFAULT_RELATIONSHIP_POLICY,
  holdsDeed,
  learningOn,
  regardFor,
  relationshipsOn,
} from "@clockgrove/kernel";
import { answeredNo, refused, type VisitorAct } from "./act.js";
import { visitorOf } from "./bodies.js";
import type { VisitorFactEvent } from "./family.js";
import { isRecord } from "./reading.js";

export function canAskDiscretion({ perception }: VisitorAct, id: ObjectId) {
  return (
    perception?.policy.deeds?.encounters?.some(
      (choice) => choice === "tell" || choice === "warn",
    ) &&
    perception.policy.actors.includes(id) &&
    perception.beliefs &&
    learningOn(perception.beliefs, id) &&
    relationshipsOn(perception.relationships ?? DEFAULT_RELATIONSHIP_POLICY, id)
  );
}

export function askDiscretion(act: VisitorAct, holderId: ObjectId, named: string) {
  const here = characterHere(act.policy, act.state, act, holderId);
  if (!here.ok) return refused(here);
  const deeds = act.perception?.policy.deeds;
  const evidence = act.locked.discretion;
  if (!deeds || !evidence || !canAskDiscretion(act, holderId))
    return refused({ code: "policy-denied", reason: "You cannot ask that here." });
  const personId = act.personaId;
  const agreed = here.character.quietFor?.includes(personId);
  if (!agreed) {
    const regard = regardFor({
      holderId,
      personId,
      deeds,
      at: Number(act.state.simulationTime),
      policy: act.perception?.relationships ?? DEFAULT_RELATIONSHIP_POLICY,
      beliefs: evidence.beliefs.filter((b) => holdsDeed(b, holderId)),
      relationships: evidence.relationships,
    });
    if (regard.response !== "welcome")
      return answeredNo(act, named, {
        code: "declined",
        reason: "They will not agree to keep quiet about you.",
      });
  }
  return act.append(
    "visitor.quiet",
    { characterId: holderId },
    {
      receipt: {
        answer: {
          characterId: named,
          outcome: "done",
          reason: "They agree to keep quiet about you.",
        },
      },
    },
  );
}

export function rememberDiscretion(state: WorldState, { payload, attribution }: VisitorFactEvent) {
  if (!isRecord(payload)) return;
  const id = decodeOpaqueId(payload.characterId, "ObjectId");
  const holder = findEntity(state.entities, id);
  if (!isCharacter(holder)) return;
  const { personaId } = visitorOf(attribution);
  if (holder.quietFor?.includes(personaId)) return state;
  const quietFor = [...(holder.quietFor ?? []), personaId].sort();
  return {
    ...state,
    entities: state.entities.map((entity) =>
      entity === holder ? { ...holder, quietFor } : entity,
    ),
  };
}
