import { fail } from "../errors.js";
import { exact, isRecord } from "../validation/shape.js";
import { code, reference } from "./parsing.js";
import type { GameReading } from "./subject.js";

export const uses = ["strike", "open", "pry", "consume"] as const;
const senses = ["listen", "touch", "light", "extinguish"] as const;
/** How a test of skill went, as the player's app reports it; `fair` is what the rules give without one. */
export const SKILL_RESULTS = ["good", "fair", "poor"] as const;
export type SkillResult = (typeof SKILL_RESULTS)[number];

export type GameFact =
  | { readonly kind: "sound-stopped" | "sound-returned"; readonly soundId: string }
  | { readonly kind: "sensed"; readonly sense: (typeof senses)[number] }
  | { readonly kind: "moved"; readonly spaceId: string }
  | { readonly kind: "put"; readonly objectId: string; readonly containerId: string }
  | { readonly kind: "pickup" | "drop"; readonly objectId: string }
  | { readonly kind: "use"; readonly use: (typeof uses)[number]; readonly targetId: string }
  /** A test of skill's result: earned only by the act the test covers, at that result. */
  | { readonly kind: "skill"; readonly test: string; readonly result: SkillResult };

/** The one of `uses` that `value` names. */
export function parseUse(value: unknown, path: string) {
  const use = uses.find((name) => name === value);
  if (!use) fail(code, path, "unknown use");
  return use;
}

/** An act or event a rule names. `tests` holds the ids of the tests of skill it may name. */
export function parseFact(
  raw: unknown,
  at: string,
  game: GameReading,
  tests: ReadonlySet<string> = new Set(game.read("skillTests")?.map((test) => test.id)),
): GameFact {
  const { spaces, entities, sounds } = game;
  if (!isRecord(raw)) fail(code, at, "expected a game event");
  const kind = raw.kind;
  const fields = (...keys: string[]) => exact(raw, ["kind", ...keys], [], at, code);
  switch (kind) {
    case "moved":
      fields("spaceId");
      return { kind, spaceId: reference(raw.spaceId, `${at}.spaceId`, spaces) };
    case "pickup":
    case "drop":
      fields("objectId");
      return { kind, objectId: reference(raw.objectId, `${at}.objectId`, entities) };
    case "put":
      fields("objectId", "containerId");
      return {
        kind,
        objectId: reference(raw.objectId, `${at}.objectId`, entities),
        containerId: reference(raw.containerId, `${at}.containerId`, entities),
      };
    case "use": {
      fields("use", "targetId");
      return {
        kind,
        use: parseUse(raw.use, `${at}.use`),
        targetId: reference(raw.targetId, `${at}.targetId`, entities),
      };
    }
    case "sensed": {
      fields("sense");
      const sense = senses.find((name) => name === raw.sense);
      if (!sense) fail(code, `${at}.sense`, "unknown sense");
      return { kind, sense };
    }
    case "sound-stopped":
    case "sound-returned":
      fields("soundId");
      return { kind, soundId: reference(raw.soundId, `${at}.soundId`, sounds) };
    case "skill": {
      fields("test", "result");
      const result = SKILL_RESULTS.find((name) => name === raw.result);
      if (!result) fail(code, `${at}.result`, "unknown skill result");
      return { kind, test: reference(raw.test, `${at}.test`, tests), result };
    }
    default:
      return fail(code, `${at}.kind`, "unknown game event");
  }
}
