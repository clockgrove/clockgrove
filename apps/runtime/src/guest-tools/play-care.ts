import { visitorMatches } from "@clockgrove/kernel";
import { definePlayedAct } from "./played-acts.js";
import { kind as choices, type Fields, list, message, text } from "./schema.js";
import type { SharedPlay } from "./shared-play.js";

const targeted = ["wear", "remove", "eat", "drink", "observe", "treat"];
// Same one-day limit as shared_sleep.
const dayMinutes = 1440;

export function defineCare() {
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
      properties: kind === "observe" || kind === "treat" ? { personaId: text } : { objectId: text },
      optional: [],
      run: (shared, { token, ...fields }) =>
        shared.act(String(token), "care", { action: { kind, ...fields } }),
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
  const look = await shared.lookAt(token, scope);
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
  const phrase = words.trim().replace(/[.!]$/u, "");
  const confirm = /^confirm (fatal|lasting) (\S+)$/iu.exec(phrase);
  if (confirm) return { kind: confirm[1]!.toLowerCase(), confirm: confirm[2] };
  const lower = phrase
    .toLowerCase()
    .replace(/^put on /u, "wear ")
    .replace(/^take off /u, "remove ");
  if (
    !/^(wear|remove|eat|drink|rest|treat|look at|agree to harm|withdraw harm agreement|take the fatal step|fatal|accept a lasting injury|lasting)\b/u.test(
      lower,
    )
  )
    return;
  if (lower === "rest") return { kind: "rest" };
  const rest = /^rest (?:for )?([1-9]\d*) minutes?$/u.exec(lower);
  if (rest && Number(rest[1]) <= dayMinutes) return { kind: "rest", minutes: Number(rest[1]) };
  const look = await shared.lookAt(token, await shared.scopeOf(token));
  const matches = list(look.care).flatMap(({ act, says }) => {
    const choice = message(act);
    if (!choice || typeof says !== "string") return [];
    const label = says.toLowerCase();
    return lower === label ||
      lower === label.replace(/^(eat|drink) from /u, "$1 ") ||
      (lower === choice.kind && ["eat", "drink", "fatal", "lasting"].includes(lower))
      ? [choice]
      : [];
  });
  return matches.length === 1 ? matches[0] : undefined;
}
