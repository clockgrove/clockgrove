import {
  answerSubjects,
  type StanceCompany,
  type StanceSpeaker,
  type StancesHeard,
  type WorldState,
} from "@clockgrove/domain";
import { invalid, RefusalSignal, type RegistrationResult, refusal } from "../execute/refusal.js";
import { WORLD_OWNER } from "../reducers/world.js";
import { gestureScope } from "../scopes.js";
import { actingCharacter } from "./character.js";
import type { WorldCommandRegistry, WorldContext } from "./input.js";
import { immediateCommandResult, physicalEmitter } from "./results.js";

/** A character's answer on the subjects its pack has a stance for ([stances](../../docs/stances.md)). */
// package-export
export const STANCE_ANSWER = "social.answer";

/** What `social.answer` carries: who spoke, and which declared subjects and claims their words name. */
// package-export
export interface StanceAnswerPayload extends StancesHeard {
  readonly schemaVersion: 1;
  readonly speaker: StanceSpeaker;
  /** The world's players are all in it together, as in a private world. */
  readonly together: boolean;
  /** Something else is said in the character's place, so it only hears. */
  readonly silent: boolean;
}

function validatePayload(payload: unknown): void {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) invalid("payload");
  const fields = payload as Record<string, unknown>;
  const keys = [
    "schemaVersion",
    "speaker",
    "subjects",
    "claims",
    "hearingModel",
    "together",
    "silent",
  ];
  if (Object.keys(fields).some((key) => !keys.includes(key))) invalid("payload");
  if (fields.schemaVersion !== 1) invalid("payload.schemaVersion");
  for (const key of ["together", "silent"])
    if (typeof fields[key] !== "boolean") invalid(`payload.${key}`);
  const named = (value: unknown): value is string =>
    typeof value === "string" && value.length > 0 && value.length <= 512 && value.trim() === value;
  if (fields.hearingModel !== undefined && !named(fields.hearingModel))
    invalid("payload.hearingModel");
  const { speaker } = fields;
  if (
    typeof speaker !== "object" ||
    speaker === null ||
    Object.keys(speaker).sort().join() !== "personaId,principalId" ||
    !Object.values(speaker).every(named)
  )
    invalid("payload.speaker");
  for (const key of ["subjects", "claims"]) {
    const ids = fields[key];
    if (!Array.isArray(ids) || !ids.every(named) || new Set(ids).size !== ids.length)
      invalid(`payload.${key}`);
  }
  if ((fields.subjects as unknown[]).length === 0) invalid("payload.subjects");
}

/** Whoever plays an open game with the speaker, and those games. */
function companyOf(
  { games }: WorldState,
  speaker: StanceSpeaker,
  everyone: boolean,
): StanceCompany {
  const playing = (games?.open ?? []).filter(({ players }) =>
    players.some(
      ({ principalId, personaId, status }) =>
        status === "playing" &&
        principalId === speaker.principalId &&
        personaId === speaker.personaId,
    ),
  );
  const people = playing
    .flatMap(({ players }) => players)
    .filter(({ status }) => status === "playing")
    .map(({ principalId, personaId }) => ({ principalId, personaId }));
  const distinct = new Map(people.map((one) => [JSON.stringify(Object.values(one)), one]));
  return {
    people: [...distinct.values()],
    games: playing.map(({ gameId }) => gameId),
    everyone,
  };
}

function runAnswer(context: WorldContext) {
  const { state, input, command } = context;
  const actor = actingCharacter(state, input.attribution.effectiveActorId);
  const { speaker, subjects, claims, hearingModel, together, silent } =
    context.payload as StanceAnswerPayload;
  const policy = input.pack.pack.policy.stances;
  const answered =
    policy &&
    answerSubjects(
      policy,
      state.stances,
      { actorId: actor.objectId, speaker },
      { subjects, claims },
      companyOf(state, speaker, together),
      command.commandId,
      silent,
    );
  if (answered === undefined)
    throw new RefusalSignal(refusal("precondition-failed", "payload.subjects"));
  physicalEmitter(context)({
    type: "social.answered",
    payload: {
      actorId: actor.objectId,
      speaker,
      hearing: hearingModel ? { source: "model", model: hearingModel } : { source: "wording" },
      ...answered,
    },
  });
  return immediateCommandResult(context);
}

export function registerStances(commands: WorldCommandRegistry): RegistrationResult {
  return commands.register({
    type: STANCE_ANSWER,
    version: 1,
    owner: WORLD_OWNER,
    // The answer is to the world as it stands when the words arrive.
    expectedRevision: "none",
    scope: gestureScope,
    validatePayload,
    handler: runAnswer,
  });
}
