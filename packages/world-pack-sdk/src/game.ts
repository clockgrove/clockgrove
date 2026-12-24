import { type CaveRules, parseCave } from "./cave.js";
import { fail } from "./errors.js";
import { type Fastening, parseFastenings } from "./fastenings.js";
import { parseRounds, type RoundRules } from "./rounds.js";
import { parseStructure, type StructurePart } from "./structures.js";
import { exact, isRecord, nonNegativeInteger, text } from "./validation/shape.js";
import type { VisitorPolicy } from "./visitor-policy.js";

export const uses = ["strike", "open", "pry", "consume"] as const;
// With the simulator's 256-turn game limit, eight visitors still have 32 turns each.
export const PRIVATE_GAME_VISITORS_CEILING = 8;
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

/** The acts a test of skill can cover: a visitor's own act, never a hearing or another result. */
export type SkillAct = Exclude<GameFact, { kind: "sound-stopped" | "sound-returned" | "skill" }>;

/** One result a test of skill allows: whether the act's own effect takes place, and the words. */
export interface SkillOutcome {
  readonly happens: boolean;
  readonly words: string;
}

/** A test of skill: the act it covers, what the player does, and what each try allows. */
export interface SkillTest {
  readonly id: string;
  readonly act: SkillAct;
  readonly does: string;
  readonly good: SkillOutcome;
  readonly fair: SkillOutcome;
  readonly poor: SkillOutcome;
}

type GameHints = {
  readonly cost?: number;
  readonly offReason?: string;
  readonly unseen?: string;
} & (
  | { readonly policy: "off" | "walkthrough" }
  | {
      readonly policy: "authored";
      readonly points: readonly {
        readonly point: string;
        readonly nudge: string;
        readonly pointer: string;
        readonly answer: string;
      }[];
    }
);

/** How a person came to know something. Nothing else gives know-how, a purchase included. */
export const knowHowCauses = ["taught", "read", "worked-out"] as const;
export type KnowHowCause = (typeof knowHowCauses)[number];

/** A named piece of know-how: the uses it opens, where it can be read, and what works it out. */
export interface KnowHowRule {
  readonly id: string;
  readonly name: string;
  readonly opens: readonly { readonly use: (typeof uses)[number]; readonly targetId: string }[];
  readonly readIn?: readonly string[];
  readonly workedOutBy?: GameFact;
}

/** Tiredness in a game: work adds one up to `limit`; rest, warmth and food take it away. */
export interface TirednessRule {
  readonly limit: number;
  readonly warm?: readonly string[];
}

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

/** When rain falls on an ordinary game: for `lasts` turns of every `every`, from the first. */
export interface GameRain {
  readonly every: number;
  readonly lasts: number;
}

const HELP = ["lift", "leg-up", "hold", "steady"] as const;

// One character per possible visitor; the text bounds keep one talk request small.
const CHARACTERS_CEILING = PRIVATE_GAME_VISITORS_CEILING;
const PERSONA_LIMIT = 2000;
const LINE_LIMIT = 500;
const KNEW_LIMIT = 16;
// Decision: as many kinds of know-how as a character's `knew` lines.
const KNOW_HOW_LIMIT = KNEW_LIMIT;
// Decision: like an expedition's capacity, a small bound keeps the winnability search finite.
const TIREDNESS_LIMIT = 8;

export interface PrivateGameRules {
  readonly cave?: CaveRules;
  readonly expedition?: {
    readonly lightId: string;
    readonly treasureId: string;
    readonly source: string;
    readonly hazard: string;
    readonly capacity: number;
    readonly goal: string;
    readonly litWarning: string;
    readonly darkWarning: string;
    readonly retreat: string;
    readonly urgent: string;
  };
  readonly hints?: GameHints;
  readonly points?: readonly {
    readonly id: string;
    readonly when: GameFact;
    readonly value?: number;
  }[];
  readonly maximumScore?: number;
  readonly ranks?: readonly { readonly score: number; readonly title: string }[];
  readonly win?: GameFact | { readonly points: readonly string[] };
  readonly visitors?: { readonly maximum: number };
  readonly characters?: readonly PrivateGameCharacter[];
  /** Fire catches, spreads and burns only when the author turns it on. */
  readonly fire?: true;
  readonly skillTests?: readonly SkillTest[];
  /** Secret orders settled together, round by round; an ordinary game only. */
  readonly rounds?: RoundRules;
  /** Bodies may be harmed; each player must agree to it when they start or join. */
  readonly harm?: true;
  readonly fastenings?: readonly Fastening[];
  /** Parts that hold each other up; take one away and what it carried may fall. */
  readonly structure?: readonly StructurePart[];
  readonly knowHow?: readonly KnowHowRule[];
  readonly tiredness?: TirednessRule;
  readonly holdings?: PrivateGameHoldings;
  readonly rain?: GameRain;
}

/** One piece a visitor can hold unseen: a card, a role, a sealed bid. */
export interface HoldingPiece {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

/**
 * What each visitor holds that only they and the rules know: `pieces` shuffled from the named
 * random `stream`, `deal` of them to each visitor, `outside` what the others can tell of a holding,
 * and `needs` the acts that a visitor without a piece is refused.
 */
export interface PrivateGameHoldings {
  readonly stream: string;
  readonly pieces: readonly HoldingPiece[];
  readonly deal: number;
  readonly outside: "count" | "nothing";
  readonly needs?: readonly {
    readonly when: Exclude<GameFact, { kind: "sound-stopped" | "sound-returned" }>;
    readonly piece: string;
    readonly refusal: string;
  }[];
}

// A shuffle draws once per piece; a hand stays small enough to read in one answer.
export const HOLDING_PIECES_CEILING = 64;
const PIECE_NAME_LIMIT = 64;

const code = "INVALID_POLICY";

function harmRule(value: unknown, path: string): true {
  if (value !== true) fail(code, path, "expected true; omit harm to keep bodies unharmed");
  return true;
}

function list(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail(code, path, "expected an array");
  return value;
}

function reference(value: unknown, path: string, ids: ReadonlySet<string>) {
  const id = text(value, path, code);
  if (!ids.has(id)) fail(code, path, "unknown game reference");
  return id;
}

function positive(value: unknown, path: string) {
  const n = nonNegativeInteger(value, path, code);
  if (!n) fail(code, path, "expected a positive integer");
  return n;
}

function parseHints(value: unknown, path: string, ids: ReadonlySet<string>): GameHints {
  const authored = isRecord(value) && value.policy === "authored";
  const raw = exact(
    value,
    authored ? ["policy", "points"] : ["policy"],
    ["cost", "offReason", "unseen"],
    path,
    code,
  );
  const options = {
    ...(Object.hasOwn(raw, "cost") && { cost: nonNegativeInteger(raw.cost, `${path}.cost`, code) }),
    ...(Object.hasOwn(raw, "offReason") && {
      offReason: text(raw.offReason, `${path}.offReason`, code),
    }),
    ...(Object.hasOwn(raw, "unseen") && { unseen: text(raw.unseen, `${path}.unseen`, code) }),
  };
  const { policy } = raw;
  if (policy === "off" || policy === "walkthrough") return { policy, ...options };
  if (policy !== "authored") fail(code, `${path}.policy`, "unknown hint policy");
  const seen = new Set<string>();
  const points = list(raw.points, `${path}.points`).map((entry, i) => {
    const at = `${path}.points[${i}]`;
    const hint = exact(entry, ["point", "nudge", "pointer", "answer"], [], at, code);
    const point = reference(hint.point, `${at}.point`, ids);
    if (seen.has(point)) fail(code, `${at}.point`, "duplicate hint point");
    seen.add(point);
    return {
      point,
      nudge: text(hint.nudge, `${at}.nudge`, code),
      pointer: text(hint.pointer, `${at}.pointer`, code),
      answer: text(hint.answer, `${at}.answer`, code),
    };
  });
  if (!points.length) fail(code, `${path}.points`, "expected at least one hint");
  return { policy, points, ...options };
}

function parseVisitors(value: unknown, path: string) {
  const visitors = exact(value, ["maximum"], [], path, code);
  const maximum = positive(visitors.maximum, `${path}.maximum`);
  if (maximum > PRIVATE_GAME_VISITORS_CEILING)
    fail(code, `${path}.maximum`, `expected at most ${PRIVATE_GAME_VISITORS_CEILING} visitors`);
  return { maximum };
}

function bounded(value: unknown, path: string, limit: number) {
  const line = text(value, path, code);
  if (line.length > limit) fail(code, path, `expected at most ${limit} characters`);
  return line;
}

/** The parts of a visitor entity and mobility policy that say whether a visitor could move it. */
interface MovableEntity {
  readonly id: string;
  readonly name: string;
  readonly light?: boolean;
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

function playedCharacters(
  rules: Pick<PrivateGameRules, "cave" | "expedition">,
  characters: readonly PrivateGameCharacter[],
  entities: readonly MovableEntity[],
  path: string,
) {
  characters.forEach(({ id }, i) => {
    const why = playedCharacter(rules, id);
    const entity = entities.find((item) => item.id === id);
    if (why && entity) fail(code, `${path}[${i}].id`, playedCharacterMessage(entity, why));
  });
}

function parseCharacters(
  value: unknown,
  path: string,
  spaces: ReadonlySet<string>,
  entities: ReadonlySet<string>,
  hidden: ReadonlySet<string>,
  described: readonly MovableEntity[],
  knowHow: ReadonlySet<string>,
  ordinary = false,
): PrivateGameCharacter[] {
  const raw = list(value, path);
  if (!raw.length || raw.length > CHARACTERS_CEILING)
    fail(code, path, `expected 1 to ${CHARACTERS_CEILING} characters`);
  const seen = new Set<string>();
  const parsed = raw.map((entry, i) => {
    const at = `${path}[${i}]`;
    const character = exact(
      entry,
      ["id", "placeId", "persona", "speech", "unavailable"],
      ordinary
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

/** A day is the game's own turn limit at most, so every round is kept at least once. */
const ROUNDS_LIMIT = 256;

function parseRain(value: unknown, path: string): GameRain {
  const rain = exact(value, ["every", "lasts"], [], path, code);
  const every = positive(rain.every, `${path}.every`);
  const lasts = positive(rain.lasts, `${path}.lasts`);
  if (lasts > every) fail(code, `${path}.lasts`, "expected at most every");
  return { every, lasts };
}

export function parseGame(
  value: unknown,
  path: string,
  spaces: ReadonlySet<string>,
  entities: ReadonlySet<string>,
  sounds: ReadonlySet<string>,
  visitor: Pick<VisitorPolicy, "spaces" | "entities" | "entrySpaceId">,
): PrivateGameRules {
  const characters = (raw: unknown, knowHow: ReadonlySet<string> = new Set(), ordinary = false) =>
    parseCharacters(
      raw,
      `${path}.characters`,
      spaces,
      entities,
      new Set(visitor.entities.flatMap((item) => (item.discoverBy || item.group ? [item.id] : []))),
      visitor.entities,
      knowHow,
      ordinary,
    );
  if (isRecord(value) && Object.hasOwn(value, "fire") && value.fire !== true)
    fail(code, `${path}.fire`, "expected true; omit fire to leave it off");
  const fire = isRecord(value) && value.fire === true && { fire: true as const };
  if (isRecord(value) && Object.hasOwn(value, "cave")) {
    // A cave may seat several visitors, as any private game may.
    exact(value, ["cave"], ["characters", "fire", "visitors"], path, code);
    const cave = parseCave(value.cave, `${path}.cave`, visitor);
    const parsed = Object.hasOwn(value, "characters") ? characters(value.characters) : undefined;
    if (parsed) playedCharacters({ cave }, parsed, visitor.entities, `${path}.characters`);
    return {
      cave,
      ...(parsed && { characters: parsed }),
      ...fire,
      ...(Object.hasOwn(value, "visitors") && {
        visitors: parseVisitors(value.visitors, `${path}.visitors`),
      }),
    };
  }
  if (isRecord(value) && Object.hasOwn(value, "expedition")) {
    exact(value, ["expedition"], ["characters", "fire"], path, code);
    const at = `${path}.expedition`;
    const rules = exact(
      value.expedition,
      [
        "lightId",
        "treasureId",
        "source",
        "hazard",
        "capacity",
        "goal",
        "litWarning",
        "darkWarning",
        "retreat",
        "urgent",
      ],
      [],
      at,
      code,
    );
    const lightId = reference(rules.lightId, `${at}.lightId`, entities);
    const treasureId = reference(rules.treasureId, `${at}.treasureId`, entities);
    if (lightId === treasureId)
      fail(code, `${at}.treasureId`, "expected distinct expedition items");
    const source = reference(rules.source, `${at}.source`, spaces);
    const hazard = reference(rules.hazard, `${at}.hazard`, spaces);
    if (source === hazard) fail(code, `${at}.source`, "expected a safe fuel source");
    const capacity = positive(rules.capacity, `${at}.capacity`);
    // Bound the fuel and reservoir dimensions of exhaustive expedition search.
    if (capacity > 6) fail(code, `${at}.capacity`, "expected at most six units");
    const expedition = {
      lightId,
      treasureId,
      source,
      hazard,
      capacity,
      goal: text(rules.goal, `${at}.goal`, code),
      litWarning: text(rules.litWarning, `${at}.litWarning`, code),
      darkWarning: text(rules.darkWarning, `${at}.darkWarning`, code),
      retreat: text(rules.retreat, `${at}.retreat`, code),
      urgent: text(rules.urgent, `${at}.urgent`, code),
    };
    if (!Object.hasOwn(value, "characters")) return { expedition, ...fire };
    const parsed = characters(value.characters);
    playedCharacters({ expedition }, parsed, visitor.entities, `${path}.characters`);
    return { expedition, characters: parsed, ...fire };
  }
  const game = exact(
    value,
    [],
    [
      "points",
      "win",
      "maximumScore",
      "ranks",
      "hints",
      "visitors",
      "characters",
      "skillTests",
      "rounds",
      "harm",
      "fastenings",
      "structure",
      "knowHow",
      "tiredness",
      "holdings",
      "fire",
      "rain",
    ],
    path,
    code,
  );
  function fact(raw: unknown, at: string): GameFact {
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
        const use = uses.find((name) => name === raw.use);
        if (!use) fail(code, `${at}.use`, "unknown use");
        return { kind, use, targetId: reference(raw.targetId, `${at}.targetId`, entities) };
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
        return { kind, test: reference(raw.test, `${at}.test`, testIds), result };
      }
      default:
        return fail(code, `${at}.kind`, "unknown game event");
    }
  }

  const testIds = new Set<string>();
  const skillTests = Object.hasOwn(game, "skillTests")
    ? list(game.skillTests, `${path}.skillTests`).map((raw, i) => {
        const at = `${path}.skillTests[${i}]`;
        const test = exact(raw, ["id", "act", "does", "good", "fair", "poor"], [], at, code);
        const id = text(test.id, `${at}.id`, code);
        if (testIds.has(id)) fail(code, `${at}.id`, "duplicate test of skill");
        testIds.add(id);
        const act = fact(test.act, `${at}.act`);
        if (act.kind === "sound-stopped" || act.kind === "sound-returned" || act.kind === "skill")
          fail(code, `${at}.act.kind`, "expected a visitor's own act");
        const covered = act as SkillAct;
        const outcome = (value: unknown, result: SkillResult): SkillOutcome => {
          const entry = exact(value, ["happens", "words"], [], `${at}.${result}`, code);
          if (typeof entry.happens !== "boolean")
            fail(code, `${at}.${result}.happens`, "expected a boolean");
          return {
            happens: entry.happens,
            words: bounded(entry.words, `${at}.${result}.words`, LINE_LIMIT),
          };
        };
        return {
          id,
          act: covered,
          does: bounded(test.does, `${at}.does`, LINE_LIMIT),
          good: outcome(test.good, "good"),
          fair: outcome(test.fair, "fair"),
          poor: outcome(test.poor, "poor"),
        };
      })
    : undefined;
  if (skillTests) {
    if (!skillTests.length) fail(code, `${path}.skillTests`, "expected at least one test of skill");
    const acts = new Set<string>();
    skillTests.forEach(({ act }, i) => {
      const key = JSON.stringify(act);
      if (acts.has(key)) fail(code, `${path}.skillTests[${i}].act`, "another test covers this act");
      acts.add(key);
    });
    // A claimed try is the player's own word, so it never stands where a score is ranked.
    if (Object.hasOwn(game, "ranks"))
      fail(code, `${path}.skillTests`, "a ranked game cannot take tests of skill");
  }

  const ids = new Set<string>();
  const points = Object.hasOwn(game, "points")
    ? list(game.points, `${path}.points`).map((raw, i) => {
        const at = `${path}.points[${i}]`;
        const point = exact(raw, ["id", "when"], ["value"], at, code);
        const id = text(point.id, `${at}.id`, code);
        if (ids.has(id)) fail(code, `${at}.id`, "duplicate point");
        ids.add(id);
        return {
          id,
          when: fact(point.when, `${at}.when`),
          ...(Object.hasOwn(point, "value") ? { value: positive(point.value, `${at}.value`) } : {}),
        };
      })
    : undefined;
  const total = points?.reduce((sum, point) => sum + (point.value ?? 1), 0) ?? 0;
  if (!Number.isSafeInteger(total))
    fail(code, `${path}.points`, "score exceeds safe integer range");
  const maximumScore = Object.hasOwn(game, "maximumScore")
    ? positive(game.maximumScore, `${path}.maximumScore`)
    : undefined;
  if (maximumScore !== undefined && (!total || maximumScore < total))
    fail(code, `${path}.maximumScore`, "expected a maximum covering all points");
  const thresholds = new Set<number>();
  const ranks = Object.hasOwn(game, "ranks")
    ? list(game.ranks, `${path}.ranks`).map((raw, i) => {
        const at = `${path}.ranks[${i}]`;
        const rank = exact(raw, ["score", "title"], [], at, code);
        const score = nonNegativeInteger(rank.score, `${at}.score`, code);
        if (!total || thresholds.has(score) || score > (maximumScore ?? total))
          fail(code, `${at}.score`, "expected a distinct score within range");
        thresholds.add(score);
        return { score, title: text(rank.title, `${at}.title`, code) };
      })
    : undefined;

  function win(raw: unknown, at: string) {
    if (!isRecord(raw) || !Object.hasOwn(raw, "points")) return fact(raw, at);
    exact(raw, ["points"], [], at, code);
    const required = list(raw.points, `${at}.points`).map((id, i) =>
      reference(id, `${at}.points[${i}]`, ids),
    );
    if (!required.length || new Set(required).size !== required.length)
      fail(code, `${at}.points`, "expected a nonempty set of points");
    return { points: required };
  }
  const knowHowIds = new Set<string>();
  const knowHow = Object.hasOwn(game, "knowHow")
    ? list(game.knowHow, `${path}.knowHow`).map((raw, i): KnowHowRule => {
        const at = `${path}.knowHow[${i}]`;
        const rule = exact(raw, ["id", "name", "opens"], ["readIn", "workedOutBy"], at, code);
        const id = text(rule.id, `${at}.id`, code);
        if (knowHowIds.has(id)) fail(code, `${at}.id`, "duplicate know-how");
        knowHowIds.add(id);
        const opens = list(rule.opens, `${at}.opens`).map((entry, j) => {
          const where = `${at}.opens[${j}]`;
          const opened = exact(entry, ["use", "targetId"], [], where, code);
          const use = uses.find((name) => name === opened.use);
          if (!use) fail(code, `${where}.use`, "unknown use");
          return { use, targetId: reference(opened.targetId, `${where}.targetId`, entities) };
        });
        if (!opens.length) fail(code, `${at}.opens`, "expected at least one use it opens");
        const readIn = Object.hasOwn(rule, "readIn")
          ? list(rule.readIn, `${at}.readIn`).map((thing, j) =>
              reference(thing, `${at}.readIn[${j}]`, entities),
            )
          : undefined;
        if (readIn && !readIn.length) fail(code, `${at}.readIn`, "expected at least one thing");
        return {
          id,
          name: bounded(rule.name, `${at}.name`, LINE_LIMIT),
          opens,
          ...(readIn && { readIn }),
          ...(Object.hasOwn(rule, "workedOutBy") && {
            workedOutBy: fact(rule.workedOutBy, `${at}.workedOutBy`),
          }),
        };
      })
    : undefined;
  if (knowHow && (!knowHow.length || knowHow.length > KNOW_HOW_LIMIT))
    fail(code, `${path}.knowHow`, `expected 1 to ${KNOW_HOW_LIMIT} kinds of know-how`);
  let tiredness: TirednessRule | undefined;
  if (Object.hasOwn(game, "tiredness")) {
    const at = `${path}.tiredness`;
    const rule = exact(game.tiredness, ["limit"], ["warm"], at, code);
    const limit = positive(rule.limit, `${at}.limit`);
    if (limit > TIREDNESS_LIMIT) fail(code, `${at}.limit`, `expected at most ${TIREDNESS_LIMIT}`);
    const warm = Object.hasOwn(rule, "warm")
      ? list(rule.warm, `${at}.warm`).map((place, j) =>
          reference(place, `${at}.warm[${j}]`, spaces),
        )
      : undefined;
    tiredness = { limit, ...(warm && { warm }) };
  }
  const won = Object.hasOwn(game, "win") ? win(game.win, `${path}.win`) : undefined;
  if (skillTests) {
    // Without an app that runs a test, every try takes its fair result, and the game must still
    // be one a player can finish: the fair result lets the act happen, and the win never waits on
    // a result only a claim reaches.
    skillTests.forEach(({ fair }, i) => {
      if (!fair.happens)
        fail(code, `${path}.skillTests[${i}].fair.happens`, "a fair try must let the act happen");
    });
    const claimed = (fact: GameFact) => fact.kind === "skill" && fact.result !== "fair";
    if (won && "points" in won) {
      won.points.forEach((id, i) => {
        if (claimed(points!.find((point) => point.id === id)!.when))
          fail(code, `${path}.win.points[${i}]`, "the win cannot wait on a good or poor try");
      });
    } else if (won && claimed(won))
      fail(code, `${path}.win`, "the win cannot wait on a good or poor try");
  }
  return {
    ...fire,
    ...(Object.hasOwn(game, "hints") && { hints: parseHints(game.hints, `${path}.hints`, ids) }),
    ...(points && { points }),
    ...(maximumScore !== undefined && { maximumScore }),
    ...(ranks && { ranks }),
    ...(won && { win: won }),
    ...(Object.hasOwn(game, "visitors") && {
      visitors: parseVisitors(game.visitors, `${path}.visitors`),
    }),
    ...(Object.hasOwn(game, "rounds") && { rounds: parseRounds(game.rounds, `${path}.rounds`) }),
    ...(Object.hasOwn(game, "harm") && { harm: harmRule(game.harm, `${path}.harm`) }),
    ...(Object.hasOwn(game, "characters") && {
      characters: characters(game.characters, knowHowIds, true),
    }),
    ...(skillTests && { skillTests }),
    ...(Object.hasOwn(game, "fastenings") && {
      fastenings: parseFastenings(game.fastenings, `${path}.fastenings`, visitor),
    }),
    ...(Object.hasOwn(game, "structure") && {
      structure: parseStructure(game.structure, `${path}.structure`, visitor),
    }),
    ...(knowHow && { knowHow }),
    ...(tiredness && { tiredness }),
    ...(Object.hasOwn(game, "holdings") && {
      holdings: parseHoldings(game.holdings, `${path}.holdings`, fact),
    }),
    ...(Object.hasOwn(game, "rain") && { rain: parseRain(game.rain, `${path}.rain`) }),
  };
}

type ActFact = NonNullable<PrivateGameHoldings["needs"]>[number]["when"];
const isAct = (fact: GameFact): fact is ActFact =>
  fact.kind !== "sound-stopped" && fact.kind !== "sound-returned";

function parseHoldings(
  value: unknown,
  path: string,
  fact: (raw: unknown, at: string) => GameFact,
): PrivateGameHoldings {
  const raw = exact(value, ["stream", "pieces", "deal", "outside"], ["needs"], path, code);
  const stream = text(raw.stream, `${path}.stream`, code);
  const ids = new Set<string>();
  const pieces = list(raw.pieces, `${path}.pieces`).map((entry, i) => {
    const at = `${path}.pieces[${i}]`;
    const piece = exact(entry, ["id", "name"], ["description"], at, code);
    const id = text(piece.id, `${at}.id`, code);
    if (ids.has(id)) fail(code, `${at}.id`, "duplicate piece");
    ids.add(id);
    return {
      id,
      name: bounded(piece.name, `${at}.name`, PIECE_NAME_LIMIT),
      ...(Object.hasOwn(piece, "description") && {
        description: bounded(piece.description, `${at}.description`, LINE_LIMIT),
      }),
    };
  });
  if (!pieces.length || pieces.length > HOLDING_PIECES_CEILING)
    fail(code, `${path}.pieces`, `expected 1 to ${HOLDING_PIECES_CEILING} pieces`);
  const deal = positive(raw.deal, `${path}.deal`);
  if (deal > pieces.length) fail(code, `${path}.deal`, "expected at most the number of pieces");
  const outside = raw.outside;
  if (outside !== "count" && outside !== "nothing")
    fail(code, `${path}.outside`, 'expected "count" or "nothing"');
  const needs = Object.hasOwn(raw, "needs")
    ? list(raw.needs, `${path}.needs`).map((entry, i) => {
        const at = `${path}.needs[${i}]`;
        const need = exact(entry, ["when", "piece", "refusal"], [], at, code);
        const when = fact(need.when, `${at}.when`);
        // A sound changes after an act; only the act itself can be refused.
        if (!isAct(when)) return fail(code, `${at}.when.kind`, "expected an act a visitor takes");
        return {
          when,
          piece: reference(need.piece, `${at}.piece`, ids),
          refusal: bounded(need.refusal, `${at}.refusal`, LINE_LIMIT),
        };
      })
    : undefined;
  return { stream, pieces, deal, outside, ...(needs && { needs }) };
}
