import { fail } from "../../errors.js";
import { exact, isRecord, nonNegativeInteger, text } from "../../validation/shape.js";
import type { VisitorEntity } from "../../visitor-policy.js";
import { bounded, code, LINE_LIMIT, list, positive, reference } from "../parsing.js";
import type { GameReading, GameSubject, PrivateGameRules } from "../subject.js";
import { type KnowHowCause, knowHowCauses } from "./know-how.js";
import { PRIVATE_GAME_VISITORS_CEILING } from "./visitors.js";

export interface PrivateGameCharacter {
  readonly id: string;
  readonly placeId: string;
  readonly persona: string;
  readonly speech: string;
  readonly knew?: readonly string[];
  /** The know-how the character has from before the game, each with how they came by it. */
  readonly knows?: readonly { readonly knowHow: string; readonly cause: KnowHowCause }[];
  readonly unavailable: string;
  /** The help this character will not give when asked, and the words it refuses with. */
  readonly declines?: {
    readonly help: readonly ("lift" | "leg-up" | "hold" | "steady")[];
    readonly line: string;
  };
  /** In an ordinary game: the things and places it owns; a deed against them is against it. */
  readonly owns?: readonly string[];
  /** In an ordinary game: its day, each place it keeps for some turns, in order, repeating. */
  readonly rounds?: readonly { readonly placeId: string; readonly turns: number }[];
  /** In an ordinary game: its trust in other characters, in basis points; 5000 for one unlisted. */
  readonly trusts?: Readonly<Record<string, number>>;
}

declare module "../subject.js" {
  interface PrivateGameRules {
    readonly characters?: readonly PrivateGameCharacter[];
  }
}

const HELP = ["lift", "leg-up", "hold", "steady"] as const;

// One character per possible visitor; the text bounds keep one talk request small.
const CHARACTERS_CEILING = PRIVATE_GAME_VISITORS_CEILING;
const PERSONA_LIMIT = 2000;
const KNEW_LIMIT = 16;
/** A day is the game's own turn limit at most, so every round is kept at least once. */
const ROUNDS_LIMIT = 256;

/** The parts of a visitor entity and mobility policy that say whether a visitor could move it. */
interface MovableEntity {
  readonly id: string;
  readonly name: string;
  readonly light?: VisitorEntity["light"];
  readonly toolUses?: readonly string[];
  readonly visitorUses?: readonly string[];
  readonly media?: unknown;
}
interface MovableBinding {
  readonly scopeType: string;
  readonly scopeId: string;
  readonly rules: Readonly<Partial<Record<string, string>>>;
}

/**
 * Why a visitor's action could pick up, put away, give, use or use up `entity`, or undefined when
 * none could. `archetype` is the mobility profile of its seeded archetype, where one is known.
 */
export function characterEntityMovable(
  entity: MovableEntity,
  bindings: readonly MovableBinding[] = [],
  archetype?: { readonly mobility: string; readonly container?: unknown },
): string | undefined {
  if (entity.light) return "a light";
  if (entity.toolUses?.length) return "a tool";
  if (entity.visitorUses?.length) return "something a visitor uses";
  if (entity.media) return "media a visitor can carry";
  if (archetype?.container) return "a container";
  if (archetype && archetype.mobility !== "anchored") return "portable";
  if (
    bindings.some(
      (binding) =>
        binding.scopeType === "object" &&
        binding.scopeId === entity.id &&
        Object.values(binding.rules).includes("allow"),
    )
  )
    return "portable";
  return undefined;
}

/** The refusal for a character whose entity a visitor could move. */
export function movableCharacterMessage(entity: MovableEntity, why: string) {
  return `character ${entity.id} stands as entity "${entity.name}" (${entity.id}), which is ${why}; a character must be something no visitor can move or use up`;
}

/**
 * Why a cave or an expedition already plays `id` by its own rules, or undefined: a visitor
 * carries its items and its lantern, and the cave moves its hermit, its tinker and its guards'
 * targets. Such an entity cannot also stand as one of the pack's characters.
 */
export function playedCharacter(
  rules: Pick<PrivateGameRules, "cave" | "expedition">,
  id: string,
): string | undefined {
  const { cave, expedition } = rules;
  if (cave) {
    if (id === cave.lightId || cave.items.some((item) => item.id === id))
      return "an item the cave lets a visitor carry";
    if (id === cave.decisions.hermit.actorId) return "the cave's hermit";
    if (id === cave.decisions.tinker.actorId) return "the cave's tinker";
    if (cave.guards.some((guard) => "targetId" in guard && guard.targetId === id))
      return "a guard's target in the cave";
  }
  if (expedition && (id === expedition.lightId || id === expedition.treasureId))
    return "an item the expedition lets a visitor carry";
  return undefined;
}

/** The refusal for a character whose entity a cave or an expedition plays by its own rules. */
export function playedCharacterMessage(entity: Pick<MovableEntity, "id" | "name">, why: string) {
  return `character ${entity.id} stands as entity "${entity.name}" (${entity.id}), which is ${why}; a character must be something the game does not play by its own rules`;
}

/** Refuses a character whose entity a cave or an expedition plays by its own rules. */
export function refusePlayedCharacters(
  rules: Pick<PrivateGameRules, "cave" | "expedition">,
  game: GameReading,
) {
  game.read("characters")?.forEach(({ id }, i) => {
    const why = playedCharacter(rules, id);
    const entity = game.visitor.entities.find((item) => item.id === id);
    if (why && entity)
      fail(code, `${game.path}.characters[${i}].id`, playedCharacterMessage(entity, why));
  });
}

function parseCharacters(value: unknown, path: string, game: GameReading): PrivateGameCharacter[] {
  const { spaces, entities } = game;
  const described: readonly MovableEntity[] = game.visitor.entities;
  const hidden = new Set(
    game.visitor.entities.flatMap((item) => (item.discoverBy || item.group ? [item.id] : [])),
  );
  const knowHow = new Set(game.read("knowHow")?.map((rule) => rule.id));
  const raw = list(value, path);
  if (!raw.length || raw.length > CHARACTERS_CEILING)
    fail(code, path, `expected 1 to ${CHARACTERS_CEILING} characters`);
  const seen = new Set<string>();
  const parsed = raw.map((entry, i) => {
    const at = `${path}[${i}]`;
    const character = exact(
      entry,
      ["id", "placeId", "persona", "speech", "unavailable"],
      game.kind === "ordinary"
        ? ["knew", "knows", "declines", "owns", "rounds", "trusts"]
        : ["knew", "knows", "declines"],
      at,
      code,
    );
    const id = reference(character.id, `${at}.id`, entities);
    if (seen.has(id)) fail(code, `${at}.id`, "duplicate character");
    // People and talk name a character outright, so its identity cannot be withheld.
    if (hidden.has(id)) fail(code, `${at}.id`, "expected an entity without discoverBy or group");
    const entity = described.find((item) => item.id === id);
    const why = entity && characterEntityMovable(entity);
    if (entity && why) fail(code, `${at}.id`, movableCharacterMessage(entity, why));
    seen.add(id);
    const placeId = reference(character.placeId, `${at}.placeId`, spaces);
    const persona = bounded(character.persona, `${at}.persona`, PERSONA_LIMIT);
    const speech = bounded(character.speech, `${at}.speech`, LINE_LIMIT);
    let knew: string[] | undefined;
    if (Object.hasOwn(character, "knew")) {
      const lines = list(character.knew, `${at}.knew`);
      if (lines.length > KNEW_LIMIT)
        fail(code, `${at}.knew`, `expected at most ${KNEW_LIMIT} lines`);
      knew = lines.map((line, j) => bounded(line, `${at}.knew[${j}]`, LINE_LIMIT));
    }
    const owns = Object.hasOwn(character, "owns")
      ? list(character.owns, `${at}.owns`).map((owned, j) => {
          const where = `${at}.owns[${j}]`;
          const ownedId = text(owned, where, code);
          if (!entities.has(ownedId) && !spaces.has(ownedId))
            fail(code, where, "expected a thing or a place");
          return ownedId;
        })
      : undefined;
    if (owns && new Set(owns).size !== owns.length) fail(code, `${at}.owns`, "duplicate owned id");
    const rounds = Object.hasOwn(character, "rounds")
      ? list(character.rounds, `${at}.rounds`).map((round, j) => {
          const where = `${at}.rounds[${j}]`;
          const keeps = exact(round, ["placeId", "turns"], [], where, code);
          return {
            placeId: reference(keeps.placeId, `${where}.placeId`, spaces),
            turns: positive(keeps.turns, `${where}.turns`),
          };
        })
      : undefined;
    if (rounds && rounds[0]?.placeId !== placeId)
      fail(code, `${at}.rounds`, "expected a day that begins at the character's placeId");
    if (rounds && rounds.reduce((sum, round) => sum + round.turns, 0) > ROUNDS_LIMIT)
      fail(code, `${at}.rounds`, `expected a day of at most ${ROUNDS_LIMIT} turns`);
    let trusts: Record<string, number> | undefined;
    if (Object.hasOwn(character, "trusts")) {
      if (!isRecord(character.trusts)) fail(code, `${at}.trusts`, "expected an object");
      trusts = {};
      for (const [other, value] of Object.entries(character.trusts)) {
        const amount = nonNegativeInteger(value, `${at}.trusts.${other}`, code);
        if (amount > 10000) fail(code, `${at}.trusts.${other}`, "expected at most 10000");
        trusts[other] = amount;
      }
    }
    const knows = Object.hasOwn(character, "knows")
      ? list(character.knows, `${at}.knows`).map((raw, j) => {
          const where = `${at}.knows[${j}]`;
          const known = exact(raw, ["knowHow", "cause"], [], where, code);
          const cause = knowHowCauses.find((name) => name === known.cause);
          if (!cause) fail(code, `${where}.cause`, "expected taught, read or worked-out");
          return { knowHow: reference(known.knowHow, `${where}.knowHow`, knowHow), cause };
        })
      : undefined;
    if (knows && new Set(knows.map((known) => known.knowHow)).size !== knows.length)
      fail(code, `${at}.knows`, "duplicate know-how");
    let declines: PrivateGameCharacter["declines"];
    if (Object.hasOwn(character, "declines")) {
      const raw = exact(character.declines, ["help", "line"], [], `${at}.declines`, code);
      const help = list(raw.help, `${at}.declines.help`);
      if (
        !help.length ||
        help.some((kind, j) => !HELP.includes(kind as never) || help.indexOf(kind) !== j)
      )
        fail(code, `${at}.declines.help`, `expected distinct help kinds of ${HELP.join(", ")}`);
      declines = {
        help: help as (typeof HELP)[number][],
        line: bounded(raw.line, `${at}.declines.line`, LINE_LIMIT),
      };
    }
    return {
      id,
      placeId,
      persona,
      speech,
      ...(knew && { knew }),
      ...(knows && { knows }),
      unavailable: bounded(character.unavailable, `${at}.unavailable`, LINE_LIMIT),
      ...(declines && { declines }),
      ...(owns && { owns }),
      ...(rounds && { rounds }),
      ...(trusts && { trusts }),
    };
  });
  parsed.forEach((character, i) => {
    for (const other of Object.keys(character.trusts ?? {}))
      if (other === character.id || !seen.has(other))
        fail(code, `${path}[${i}].trusts.${other}`, "expected another character");
  });
  return parsed;
}

export const characters: GameSubject<"characters"> = {
  kinds: ["ordinary", "cave", "expedition"],
  order: 130,
  parse: parseCharacters,
};
