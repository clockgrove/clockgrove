import type {
  BeliefRevisedPayload,
  ObjectId,
  RelationshipRevisedPayload,
} from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import { type BeliefPolicy, learningOn } from "../../cognition/beliefs.js";
import type { WorldPerceptionPolicy } from "../../cognition/perceptions.js";
import { deedReply } from "../../cognition/regard.js";
import {
  DEFAULT_RELATIONSHIP_POLICY,
  type RelationshipPolicy,
  relationshipsOn,
} from "../../cognition/relationships.js";
import { declaredActors } from "../../perception/declarations.js";
import { characterHere } from "../characters.js";
import type { VisitorFamily } from "../family.js";
import type { VisitorMap } from "../map.js";
import type { Visitor } from "../possessions.js";

declare module "../family.js" {
  interface VisitorFamilies {
    discretion: true;
  }
}

// The existing visitor.ask command owns the duration of every request.
export const discretionFamily: VisitorFamily<"discretion"> = { id: "discretion", lengths: {} };

interface Perception {
  readonly policy: WorldPerceptionPolicy;
  readonly beliefs?: BeliefPolicy;
  readonly relationships?: RelationshipPolicy;
}

export function canAskDiscretion(perception: Perception | undefined, id: ObjectId) {
  return (
    perception?.policy.deeds?.encounters?.some(
      (choice) => choice === "tell" || choice === "warn",
    ) &&
    declaredActors(perception.policy).has(id) &&
    perception.beliefs &&
    learningOn(perception.beliefs, id) &&
    relationshipsOn(perception.relationships ?? DEFAULT_RELATIONSHIP_POLICY, id)
  );
}

export function decideDiscretion(
  map: VisitorMap,
  state: WorldState,
  visitor: Pick<Visitor, "personaId" | "spaceId" | "senses">,
  holderId: ObjectId,
  perception: Perception | undefined,
  evidence:
    | {
        readonly personaId: string;
        readonly beliefs: readonly BeliefRevisedPayload[];
        readonly relationships: readonly RelationshipRevisedPayload[];
      }
    | undefined,
  appearance: Parameters<typeof deedReply>[1] = { recognized: true, height: undefined },
) {
  const here = characterHere(map, state, visitor, holderId);
  if (!here.ok) return here;
  const deeds = perception?.policy.deeds;
  if (
    !deeds ||
    evidence?.personaId !== visitor.personaId ||
    !canAskDiscretion(perception, holderId)
  )
    return { ok: false, code: "policy-denied", reason: "You cannot ask that here." } as const;
  const personId = visitor.personaId;
  if (!here.character.quietFor?.includes(personId)) {
    const reason = deedReply(
      {
        holderId,
        personId,
        deeds,
        at: Number(state.simulationTime),
        policy: perception?.relationships ?? DEFAULT_RELATIONSHIP_POLICY,
        beliefs: evidence.beliefs,
        relationships: evidence.relationships,
      },
      appearance,
    );
    if (reason)
      return {
        ok: false,
        code: "declined",
        reason,
      } as const;
  }
  return { ok: true, reason: "They agree to keep quiet about you." } as const;
}
