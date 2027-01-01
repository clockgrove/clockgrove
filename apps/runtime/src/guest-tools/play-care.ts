import { visitorMatches } from "@clockgrove/kernel";
import { offeredWords, withoutSentenceMark } from "./offered-words.js";
import { definePlayedAct } from "./played-acts.js";
import { kind as choices, type Fields, list, message, text } from "./schema.js";
import type { SharedPlay } from "./shared-play.js";

const targeted = ["wear", "remove", "eat", "drink", "observe", "treat"];
// Same one-day limit as \`sleep\`.
const dayMinutes = 1440;

export function defineCare() {
  definePlayedAct("condition", {
    properties: {},
    optional: [],
    run: (shared, { token }) =>
      shared.act(String(token), "care", { action: { kind: "condition" } }),
  });
  definePlayedAct("injure", {
    description:
      "Accept a reversible injury to yourself only with the player's explicit agreement.",
    properties: { agree: { type: "array", items: choices("harm"), minItems: 1, maxItems: 1 } },
    optional: [],
    run: (shared, { token, agree }) =>
      shared.act(String(token), "care", { action: { kind: "injure", agree } }),
  });
  definePlayedAct("harm-agreement", {
    description:
      "Read the harm question to the player. Only send their explicit choice. Including away allows injuries even while stepped out.",
    properties: { choice: choices("present", "including-away", "withdraw") },
    optional: [],
    run: (shared, { token, choice }) =>
      shared.act(String(token), "care", { action: { kind: "harm-agreement", choice } }),
  });
  for (const kind of targeted) {
    definePlayedAct(kind, {
      properties: {
        ...(kind === "observe" || kind === "treat" ? { personaId: text } : { objectId: text }),
        ...((kind === "eat" || kind === "drink") && { confirm: text }),
      },
      optional: kind === "eat" || kind === "drink" ? ["confirm"] : [],
      run: (shared, { token, confirm, ...fields }) =>
        shared.act(String(token), "care", {
          action: { kind, ...fields },
          ...(confirm !== undefined && { confirmCommandId: confirm }),
        }),
    });
  }
  definePlayedAct("rest", {
    properties: { minutes: { type: "integer", minimum: 1, maximum: dayMinutes } },
    optional: ["minutes"],
    run: (shared, { token, minutes }) =>
      shared.act(String(token), "wait", { rest: true, ...(minutes !== undefined && { minutes }) }),
  });
  for (const kind of ["lasting", "fatal"])
    definePlayedAct(kind, {
      description:
        kind === "lasting"
          ? "Ask about a lasting injury. Read the warning to the player and repeat with its confirm only if they agree."
          : "Ask for the consequence of a fatal step. Only after the player agrees, repeat with the warning's confirm.",
      properties: { confirm: text },
      optional: ["confirm"],
      run: (shared, { token, confirm }) =>
        shared.act(String(token), "care", {
          action: { kind, agree: kind === "fatal" ? ["harm", "fatal"] : [] },
          ...(confirm !== undefined && { confirmCommandId: confirm }),
        }),
    });
}

/** Guessed ids must not reveal who is here or what they need. The locked decision
 * still checks the body and its surroundings after this look. */
export async function unavailableCare(
  shared: SharedPlay,
  token: string,
  action: Fields & { kind: string },
) {
  if (!targeted.includes(action.kind)) return;
  const scope = await shared.scopeOf(token);
  const look = await shared.lookAt(token, scope, { targets: true });
  const held =
    typeof action.objectId === "string"
      ? visitorMatches(
          list(look.carried).map(({ id, name }) => ({ id, name })),
          action.objectId,
        )
      : [];
  const seen =
    typeof action.personaId === "string" ? visitorMatches(look.people, action.personaId) : [];
  if (
    list(look.care).some(({ act }) => {
      const choice = message(act);
      return (
        choice?.kind === action.kind &&
        (choice.objectId === action.objectId || held.some(({ id }) => id === choice.objectId)) &&
        (choice.personaId === action.personaId || seen.some(({ id }) => id === choice.personaId))
      );
    })
  )
    return;
  return shared.observed(token, scope, {
    status: "refused",
    code: "unavailable",
    reason: "That action is not available here.",
  });
}

/** Match a whole phrase, never infer an irreversible choice from a model or partial words. */
export async function careWords(
  shared: SharedPlay,
  token: string,
  words: string,
): Promise<Fields | undefined> {
  const phrase = words.trim();
  const sentence = withoutSentenceMark(phrase);
  const confirm = /^confirm (fatal|lasting) (\S+)$/iu.exec(sentence);
  if (confirm) return { kind: confirm[1]!.toLowerCase(), confirm: confirm[2] };
  const lower = sentence.toLowerCase();
  if (
    !/^(put on|take off|wear|remove|eat|drink|rest|treat|look at|agree to harm|withdraw harm agreement|take the fatal step|fatal|accept a lasting injury|lasting)\b/u.test(
      lower,
    )
  )
    return;
  if (lower === "rest") return { kind: "rest" };
  const rest = /^rest (?:for )?([1-9]\d*) minutes?$/u.exec(lower);
  if (rest && Number(rest[1]) <= dayMinutes) return { kind: "rest", minutes: Number(rest[1]) };
  const look = await shared.lookAt(token, await shared.scopeOf(token), { targets: true });
  return offeredWords(
    look.care,
    phrase.toLowerCase(),
    sentence.toLowerCase(),
    (input, label, choice) => {
      const words = input.replace(/^put on /u, "wear ").replace(/^take off /u, "remove ");
      return (
        words === label.replace(/^(eat|drink) from /u, "$1 ") ||
        (words === choice.kind && ["eat", "drink", "fatal", "lasting"].includes(words))
      );
    },
  );
}
