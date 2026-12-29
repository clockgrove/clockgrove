import { decodeOpaqueId } from "@clockgrove/contracts";
import { findEntity, isCharacter } from "@clockgrove/domain";
import { passageHeld, type VisitorMap, wayHelpDenial } from "@clockgrove/kernel";
import { outOfPlace } from "../visitor/crossing.js";
import { VISITOR_DECISION, VISITOR_SPEECH, VISITOR_TRANSITION } from "../visitor/events.js";
import { isRecord } from "../visitor/reading.js";
import { type Acting, withActs } from "./acting.js";
import { residentResponse, withResidentGraphs } from "./encounters.js";
import { type CharacterModel, CharactersPrepared, characterFailure } from "./game-character.js";
import { followingEvent } from "./record.js";
import type { WorldCommandAppend } from "./types.js";

type Point = NonNullable<VisitorMap["residentDecisions"]>[number];

// A bounded second answer records a motive without soliciting private free text.
const motives: Record<string, string> = {
  safety: "Avoid danger",
  help: "Help the visitor",
  protect: "Protect something or someone",
  trust: "Build trust",
  conceal: "Keep something secret",
  interest: "Pursue my own interests",
};

function answer(
  {
    locked,
    request: {
      command: { commandId },
    },
  }: Acting,
  point: Point,
  model: CharacterModel | undefined,
) {
  const { actorId, when, choices, model: config } = point;
  const revision = String(locked.revision);
  const key = JSON.stringify(["encounter", actorId, point.id]);
  if (config && model && !locked.characterAnswers) {
    throw new CharactersPrepared({ revision, keys: [key] }, async () => {
      const pick = async () => {
        const decider = model(actorId, commandId, config.alias, config.maxCostMicrousd);
        if (!decider) return { key, modelStatus: "off" as const };
        // Neither pack ids nor the consequences hidden behind labels are observations.
        const result = await decider.pick({
          alias: config.alias,
          callId: JSON.stringify([commandId, key]),
          instructions: "Choose your response as the resident.",
          state: JSON.stringify({ visitor: when.kind === "enter" ? "arrived" : when.label }),
          options: Object.fromEntries(
            choices.map(({ label }, index) => ["response_" + index, label]),
          ),
          choices: {
            motive: { options: motives, instructions: "Why are you choosing that response?" },
          },
        });
        if (result.status !== "completed") return { key, modelStatus: characterFailure(result) };
        const action = choices.find((_, i) => result.label === "response_" + i)?.id;
        const motive = result.choices?.motive;
        return action && motive && Object.hasOwn(motives, motive)
          ? { key, action, reason: motives[motive]!, modelStatus: "picked" as const }
          : { key, modelStatus: "invalid" as const };
      };
      return {
        revision,
        gameCharacters: [await pick().catch(() => ({ key, modelStatus: "unavailable" as const }))],
      };
    });
  }
  const saved = locked.characterAnswers;
  const selected =
    saved?.revision === revision
      ? saved.gameCharacters.find((item) => item.key === key)
      : undefined;
  const choice = choices.find((one) => one.id === selected?.action);
  return { choice, reason: selected?.reason, modelStatus: selected?.modelStatus ?? "off" };
}

/** Only the triggering visitor's recorded gesture or arrival can prompt a reply. */
export function decideEncounter(
  acting: Acting,
  step: WorldCommandAppend,
  model: CharacterModel | undefined,
  gesture: boolean,
) {
  const {
    installed: { policy },
    request,
    behavior,
  } = acting;
  const { after, state } = step;
  if (!after || !state || step.outcome !== "committed" || step.continuation) return step;
  const cause = step.events.find(
    (event) => event.type === (gesture ? VISITOR_SPEECH : VISITOR_TRANSITION),
  );
  const seen = cause?.payload;
  if (!cause || !isRecord(seen)) return step;
  const point = policy.residentDecisions?.find(
    ({ spaceId, when }) =>
      spaceId === seen.spaceId &&
      (gesture
        ? when.kind === "act" && seen.kind === "emote" && when.label === seen.text
        : when.kind === "enter" && (seen.kind === "joined" || seen.kind === "moved")),
  );
  if (!point) return step;
  const { actorId } = point;
  const witnessed = (ids: unknown) => Array.isArray(ids) && ids.includes(actorId);
  if (
    gesture
      ? !witnessed(seen.witnesses)
      : !witnessed(seen.arrivals) && !witnessed(seen.heardArrivals)
  )
    return step;
  const resident = findEntity(after.state.entities, actorId);
  if (
    !isCharacter(resident) ||
    resident.spaceId !== point.spaceId ||
    resident.heldBy ||
    resident.containment?.containerId
  )
    return step;
  const apply = ({ effect, cue }: Point["choices"][number]) => {
    const respond = (type: "character.go" | "character.call", payload: object) =>
      residentResponse(
        acting,
        after,
        state,
        step.events.length,
        actorId,
        type,
        { schemaVersion: 1, ...payload },
        cause.eventId,
        undefined,
        cue ?? "choice",
      );
    if (effect.kind === "quiet") return;
    if (effect.kind === "say") return respond("character.call", { text: effect.line });
    const way = policy.spaces
      .find((one) => one.id === resident.spaceId)
      ?.exits.find((exit) => exit.name === effect.exit);
    if (
      !way ||
      wayHelpDenial(way) ||
      passageHeld(policy, after.state, resident.spaceId, way.name) ||
      outOfPlace(behavior.policy, after.state, decodeOpaqueId(way.to, "SpaceId"))
    )
      return;
    return respond("character.go", { toSpaceId: way.to, reason: "Leaving the room" });
  };
  const fallback = point.choices.find((one) => one.id === point.fallback)!;
  const picked = answer(acting, point, model);
  let modelStatus = picked.modelStatus;
  let choice = picked.choice ?? fallback;
  let reason = picked.reason ?? (point.model ? "No usable model answer" : "No model requested");
  let response = apply(choice);
  if (choice.effect.kind !== "quiet" && !response?.after) {
    choice = fallback;
    if (modelStatus === "picked") modelStatus = "invalid";
    reason = "The selected act was unavailable";
    response = apply(choice);
  }
  const events = [...step.events, ...(response?.events ?? [])];
  const evidence = followingEvent(
    request,
    events,
    VISITOR_DECISION,
    {
      actorId,
      point: point.id,
      choice: choice.id,
      modelStatus,
      reason,
      trigger: cause.eventId,
    },
    { simulationTime: after.state.simulationTime, privacyClass: "operator_evidence" },
  );
  const acts = response ? [response] : [];
  return withResidentGraphs(
    withActs(acting, step, acts, {
      after: response?.after ?? after,
      state: response?.state ?? state,
      events: [...events, evidence],
      privateResponses: [
        ...(step.privateResponses ?? []),
        ...(response?.events.map((event) => event.eventId) ?? []),
        evidence.eventId,
      ],
    }),
    acts,
  );
}
