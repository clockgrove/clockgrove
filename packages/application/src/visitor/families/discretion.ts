import { decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import { findEntity, isCharacter, type WorldState } from "@clockgrove/domain";
import {
  canAskDiscretion,
  decideDiscretion,
  perceiveVisitorSpeech,
  resolveVisitorTarget,
  usesVisitorHandles,
} from "@clockgrove/kernel";
import { computePayloadHash } from "../../journal-verification.js";
import { answeredNo, heldBy, refused, type VisitorAct } from "../act.js";
import { visitorOf } from "../bodies.js";
import { askerAppearance } from "../deeds.js";
import type { VisitorFactEvent, VisitorFamily } from "../family.js";
import { dialogue } from "../handling.js";
import { offer, offersFrom } from "../offers.js";
import { holdsOnly, isRecord, joined, textsIn } from "../reading.js";
import { atRecordedTime } from "../recorded.js";
import { witnessIds } from "../transitions.js";

function askDiscretion(act: VisitorAct, holderId: ObjectId, named: string) {
  const evidence = act.locked.discretion;
  const appearanceOfAsker = askerAppearance(act, holderId);
  const anonymous = appearanceOfAsker.height
    ? act.locked.encounters?.beliefs.filter((b) => b.deed?.doer?.personId === undefined)
    : undefined;
  const decision = decideDiscretion(
    act.policy,
    act.state,
    act,
    holderId,
    act.perception,
    evidence && anonymous?.length
      ? { ...evidence, beliefs: [...evidence.beliefs, ...anonymous] }
      : evidence,
    appearanceOfAsker,
  );
  if (!decision.ok)
    return decision.code === "declined" ? answeredNo(act, named, decision) : refused(decision);
  const appearance = dialogue(act, holderId);
  return act.perceiveEvents(
    act.append(
      "visitor.quiet",
      { characterId: holderId, spaceId: act.spaceId, dialogue: appearance },
      {
        receipt: {
          answer: {
            characterId: named,
            outcome: "done",
            reason: decision.reason,
          },
        },
      },
    ),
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
  offers: offersFrom(({ act, things }) => {
    if (!act.installed.spaceDefinitions) return [];
    return things.flatMap((character) =>
      isCharacter(character.entity) && canAskDiscretion(act.perception, character.objectId)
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
  }),
  run(act, { askedResident: named }) {
    const held = heldBy(act);
    if (!held.ok) return held.refusal;
    if (!usesVisitorHandles(act.policy)) return askDiscretion(act, named, named);
    const found = resolveVisitorTarget(act.policy, act.current, act, named);
    return found.ok ? askDiscretion(act, found.objectId, named) : refused(found);
  },
  recover(event) {
    const { payload } = event;
    if (!isRecord(payload) || !isRecord(payload.dialogue)) return;
    const spaceId = decodeOpaqueId(payload.spaceId, "SpaceId");
    const observers = witnessIds(payload.dialogue.seen).map((observerId) => ({
      observerId,
      modality: "sight" as const,
      reasonCode:
        observerId === payload.characterId
          ? ("direct-target" as const)
          : ("space-contents" as const),
    }));
    return atRecordedTime(event, (state, policy, options) =>
      perceiveVisitorSpeech(
        state,
        {
          type: "visitor.quiet",
          eventId: event.eventId,
          commandId: event.commandId,
          spaceId,
          observers,
        },
        policy,
        options,
      ),
    );
  },
  facts: { "visitor.quiet": rememberDiscretion },
  receipt(event) {
    return { ...event, payload: {}, payloadHash: computePayloadHash({}) };
  },
};
