import { decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import { findEntity, isCharacter, type WorldState } from "@clockgrove/domain";
import {
  characterHere,
  DEFAULT_RELATIONSHIP_POLICY,
  hidesVisitorItems,
  holdsDeed,
  learningOn,
  regardFor,
  relationshipsOn,
  resolveVisitorTarget,
} from "@clockgrove/kernel";
import { computePayloadHash } from "../../journal-verification.js";
import { answeredNo, heldBy, refused, type VisitorAct } from "../act.js";
import { visitorOf } from "../bodies.js";
import type { VisitorFactEvent, VisitorFamily } from "../family.js";
import { offer } from "../offers.js";
import { holdsOnly, isRecord, joined, textsIn } from "../reading.js";

function canAskDiscretion({ perception }: VisitorAct, id: ObjectId) {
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

function askDiscretion(act: VisitorAct, holderId: ObjectId, named: string) {
  const here = characterHere(act.policy, act.state, act, holderId);
  if (!here.ok) return refused(here);
  const deeds = act.perception?.policy.deeds;
  const evidence = act.locked.discretion;
  if (!deeds || evidence?.personaId !== act.personaId || !canAskDiscretion(act, holderId))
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

function rememberDiscretion(state: WorldState, { payload, attribution }: VisitorFactEvent) {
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

declare module "../family.js" {
  interface VisitorFamilies {
    discretion: { readonly askedResident: ObjectId };
  }
}

export const discretionFamily: VisitorFamily<"discretion"> = {
  id: "discretion",
  commands: ["visitor.ask"],
  events: ["visitor.quiet"],
  perceived: true,
  decode({ payload, installed }) {
    const { action } = payload;
    if (
      !installed.spaceDefinitions ||
      !holdsOnly(payload, "characterId", "action") ||
      !isRecord(action) ||
      action.kind !== "quiet" ||
      Object.keys(action).length !== 1
    )
      return;
    return joined({ askedResident: decodeOpaqueId(payload.characterId, "ObjectId") });
  },
  reads({ payload }, { world }) {
    return world.structure ? undefined : { named: textsIn(payload) };
  },
  offers({ act, things }) {
    if (!act.installed.spaceDefinitions) return [];
    return things.flatMap((character) =>
      isCharacter(character.entity) && canAskDiscretion(act, character.objectId)
        ? [
            offer(
              { kind: "ask", characterId: character.id, act: "quiet" },
              `ask ${character.name} to keep quiet about you`,
              "visitor.ask",
              { characterId: character.id, action: { kind: "quiet" } },
            ),
          ]
        : [],
    );
  },
  run(act, { askedResident: named }) {
    const held = heldBy(act);
    if (!held.ok) return held.refusal;
    if (!hidesVisitorItems(act.policy)) return askDiscretion(act, named, named);
    const found = resolveVisitorTarget(act.policy, act.current, act, named);
    return found.ok ? askDiscretion(act, found.objectId, named) : refused(found);
  },
  facts: { "visitor.quiet": rememberDiscretion },
  receipt(event) {
    return { ...event, payload: {}, payloadHash: computePayloadHash({}) };
  },
};
