import {
  type BringingPolicy,
  ContractDecodeError,
  decodeNarrator,
  MEDIA_KINDS,
  type MediaKind,
  type Narrator,
} from "@clockgrove/contracts";
import { parseBringing } from "./bringing-policy.js";
import { type CommonsPolicy, parseCommonsPolicy } from "./commons-policy.js";
import { fail } from "./errors.js";
import { uses } from "./game/acts.js";
import type { PrivateGameRules } from "./game/subject.js";
import { characterEntityMovable, movableCharacterMessage } from "./game/subjects/characters.js";
import { parseGame } from "./game.js";
import { type GameDeclaration, parseGames } from "./games-policy.js";
import { parseVisitorMobility, type VisitorMobility } from "./mobility-policy.js";
import { type KnowHow, parseKnowHow, parseTiredness, type Tiredness } from "./people-policy.js";
import { validatePhrase } from "./perception-description.js";
import { deepFreeze } from "./validation/collections.js";
import {
  compareText,
  exact,
  identity,
  isRecord,
  isResourcePath,
  nonNegativeInteger,
  type Rec,
  text,
} from "./validation/shape.js";

export const VISITOR_POLICY_TYPE = "clockgrove.visitor-policy";

export interface NameReading {
  readonly proper?: true;
  readonly article?: string;
}

interface Description extends NameReading {
  readonly id: string;
  readonly name: string;
  readonly description: string;
}

type ObjectUse = (typeof uses)[number];

interface VisitorEntity extends Description {
  readonly light?: boolean;
  readonly discoverBy?: "listen" | "touch";
  readonly group?: string;
  readonly toolUses?: readonly ObjectUse[];
  readonly targetUses?: readonly ObjectUse[];
  readonly visitorUses?: readonly ObjectUse[];
  readonly irreversible?: boolean;
  readonly irreversibleUses?: readonly ObjectUse[];
  readonly media?: FoundMedia;
  /** A resident's plain answer to a guest who talks to it when it has no other. */
  readonly unavailable?: string;
  /** What a character takes, keeps and does when a visitor offers or asks. */
  readonly manner?: VisitorManner;
}

/** What a character does of what it is asked: `teach` is to teach the asker, `lift` to lift with them. */
export const ASKED_ACTS = ["go", "take", "drop", "give", "use", "teach", "lift"] as const;

/** A character's own rules for what visitors offer it and ask of it. */
export interface VisitorManner {
  /** The only things it takes: entity ids, or mobility archetype ids; absent, anything. */
  readonly wants?: readonly string[];
  /** What it holds and won't part with when asked: entity or mobility archetype ids. */
  readonly keeps?: readonly string[];
  /** The acts it does when asked; absent, none. */
  readonly heeds?: readonly (typeof ASKED_ACTS)[number][];
}

export interface FoundMedia {
  readonly kind: "recording" | "photograph" | "film";
  readonly transcript?: string;
  readonly description?: string;
  readonly assetId?: string;
  /** The file the pack carries for `assetId`, a path inside its `media/` directory. */
  readonly file?: string;
  readonly playerId?: string;
  readonly needsLight?: true;
  /** In a published copy of a pack: the file's name, `assetId` and words are left out. */
  readonly withheld?: true;
}

/** What a thing of a published copy says in place of the words left out. */
export const WITHHELD_WORDS = "You can open this in the world.";

// 4000 leaves room for a caption under 96 units within the 4096-unit perception description.
const MEDIA_TEXT_LIMIT = 4000;

function foundMedia(media: unknown, path: string, thing: string): FoundMedia {
  if (!isRecord(media)) return fail("INVALID_POLICY", path, "expected a record");
  const kind = media.kind;
  if (kind !== "recording" && kind !== "photograph" && kind !== "film")
    return fail("INVALID_POLICY", `${path}.kind`, "expected recording, photograph or film");
  const words = kind === "recording" ? "transcript" : "description";
  const withheld = Object.hasOwn(media, "withheld");
  if (withheld && media.withheld !== true)
    fail("INVALID_POLICY", `${path}.withheld`, "expected true; omit withheld otherwise");
  const own = withheld ? ["withheld"] : [words, "assetId", "file"];
  const keys = ["kind", ...own, "playerId", "needsLight"];
  for (const key of Object.keys(media).sort(compareText))
    if (!keys.includes(key)) fail("INVALID_POLICY", `${path}.${key}`, `not allowed on a ${kind}`);
  const written = withheld
    ? WITHHELD_WORDS
    : text(media[words], `${path}.${words}`, "INVALID_POLICY");
  if (written.length > MEDIA_TEXT_LIMIT)
    fail("INVALID_POLICY", `${path}.${words}`, `expected at most ${MEDIA_TEXT_LIMIT} characters`);
  if (Object.hasOwn(media, "file") && !isResourcePath(media.file))
    fail(
      "INVALID_RESOURCE_PATH",
      `${path}.file`,
      `"${thing}" names ${JSON.stringify(media.file)}, which is no normalized path inside media/`,
    );
  if (Object.hasOwn(media, "file") && !Object.hasOwn(media, "assetId"))
    fail(
      "INVALID_POLICY",
      `${path}.assetId`,
      `"${thing}" names media/${media.file} without the asset id it opens by`,
    );
  if (Object.hasOwn(media, "needsLight") && media.needsLight !== true)
    fail("INVALID_POLICY", `${path}.needsLight`, "expected true; omit needsLight otherwise");
  return {
    kind,
    [words]: written,
    ...(Object.hasOwn(media, "assetId") && { assetId: identity(media.assetId, `${path}.assetId`) }),
    ...(Object.hasOwn(media, "file") && { file: media.file as string }),
    ...(Object.hasOwn(media, "playerId") && {
      playerId: text(media.playerId, `${path}.playerId`, "INVALID_POLICY"),
    }),
    ...(media.needsLight === true && { needsLight: true as const }),
    ...(withheld && { withheld: true as const }),
  };
}

/** Decision: a week, so that a way there and back still fits an order's thirty days. */
const MAX_WAY_MINUTES = 10_080;

/**
 * What a passage allows a carrying visitor: how wide it is, the grams it bears, and a climb; and
 * whether it takes a second person: `high` a leg up, `steady` someone steadying it. `minutes` is the
 * world time it takes a character sent through it with an order.
 */
export interface VisitorWay {
  readonly width?: "tight" | "ordinary" | "wide";
  readonly bears?: number;
  readonly climb?: true;
  readonly high?: true;
  readonly steady?: true;
  readonly minutes?: number;
}

interface VisitorExit {
  readonly name: string;
  readonly to: string;
  readonly lit?: boolean;
  readonly reverse?: string;
  readonly way?: VisitorWay;
}

function way(value: unknown, path: string): VisitorWay {
  const raw = exact(
    value,
    [],
    ["width", "bears", "climb", "high", "steady", "minutes"],
    path,
    "INVALID_POLICY",
  );
  if (Object.hasOwn(raw, "width") && !["tight", "ordinary", "wide"].includes(raw.width as string))
    fail("INVALID_POLICY", `${path}.width`, "expected tight, ordinary or wide");
  for (const flag of ["climb", "high", "steady"])
    if (Object.hasOwn(raw, flag) && raw[flag] !== true)
      fail("INVALID_POLICY", `${path}.${flag}`, `expected true; omit ${flag} otherwise`);
  let bears: number | undefined;
  if (Object.hasOwn(raw, "bears")) {
    bears = nonNegativeInteger(raw.bears, `${path}.bears`, "INVALID_POLICY");
    if (!bears) fail("INVALID_POLICY", `${path}.bears`, "expected positive grams");
  }
  let minutes: number | undefined;
  if (Object.hasOwn(raw, "minutes")) {
    minutes = nonNegativeInteger(raw.minutes, `${path}.minutes`, "INVALID_POLICY");
    if (!minutes || minutes > MAX_WAY_MINUTES)
      fail("INVALID_POLICY", `${path}.minutes`, "expected 1 to 10080 minutes");
  }
  return {
    ...(Object.hasOwn(raw, "width") && { width: raw.width as NonNullable<VisitorWay["width"]> }),
    ...(bears !== undefined && { bears }),
    ...(raw.climb === true && { climb: true as const }),
    ...(raw.high === true && { high: true as const }),
    ...(raw.steady === true && { steady: true as const }),
    ...(minutes !== undefined && { minutes }),
  };
}

interface StandingSound {
  readonly id: string;
  readonly spaceId?: string;
  readonly entityId?: string;
  readonly silentWhenLit?: boolean;
  readonly fromByExit?: Readonly<Record<string, string>>;
  readonly radius: number;
  readonly silentWhenBurningIn?: readonly string[];
  readonly description: string;
  readonly stopped: string;
  readonly returned: string;
}

const states = ["found", "marked", "broken", "opened", "consumed"] as const;
const actions = ["listen", "touch", "referee", ...uses] as const;

interface StateCondition {
  readonly entityId: string;
  readonly state: (typeof states)[number];
  readonly actions?: readonly (typeof actions)[number][];
  readonly dark?: boolean;
  readonly soundId?: string;
  readonly reason: string;
}

/** A world event that rouses someone who waits, and what they are told of it. */
export interface RousingEvent {
  readonly event: string;
  readonly text: string;
  /** Fields of the event's payload, each with the value it must have; absent, any such event. */
  readonly when?: Readonly<Record<string, string | number | boolean>>;
}

export interface VisitorPolicy {
  readonly type: typeof VISITOR_POLICY_TYPE;
  readonly schemaVersion: 1;
  readonly entrySpaceId: string;
  readonly opening?: string;
  /** Lets guests with no account join the shared space through the world's own `/mcp`. */
  readonly sharedGuests?: boolean;
  /** How many visitors may have a place in the world at once; absent, any number. */
  readonly maximumPlayers?: number;
  /**
   * How long kinds of act take where time moves with play, in milliseconds of world time, instead of
   * the engine's own lengths; 0 takes no time. Talk, orders, sounds, showing and looking closely never take any.
   */
  readonly actLengths?: Readonly<Record<string, number>>;
  /** What ends a wait early where time moves with play. */
  readonly rousing?: readonly RousingEvent[];
  /** What a body carries depends on its hands, its strength and the thing; absent leaves it out. */
  readonly carrying?: true;
  readonly spaces: readonly (Description & {
    readonly exits: readonly VisitorExit[];
    readonly dark?: boolean;
    readonly lights?: readonly string[];
    readonly denyEntry?: string;
  })[];
  readonly narrator?: Narrator;
  /** The world's paper: its name and masthead line, for the guest `gazette` edition. */
  readonly gazette?: { readonly name: string; readonly masthead: string };
  readonly presentation?: {
    readonly voice: string;
    readonly media: readonly ("text" | "image" | "audio")[];
  };
  /** Media kinds the world allows visitors; absent allows none. */
  readonly allowedMedia?: readonly MediaKind[];
  /** The kinds of `allowedMedia` granted to shared-space guests, whose token carries no grant. */
  readonly guestMedia?: readonly MediaKind[];
  /** What visitors may bring in as photographs and recordings; absent, visitors bring nothing. */
  readonly bringing?: BringingPolicy;
  readonly game?: PrivateGameRules;
  readonly stateConditions?: readonly StateCondition[];
  readonly standingSounds?: readonly StandingSound[];
  readonly mobility?: VisitorMobility;
  readonly commons?: CommonsPolicy;
  readonly games?: readonly GameDeclaration[];
  /** What people here can know how to do, and which uses need it. */
  readonly knowHow?: readonly KnowHow[];
  /** How work tires people; absent, nobody tires. */
  readonly tiredness?: Tiredness;
  readonly entities: readonly VisitorEntity[];
  readonly eventPhrasing?: readonly { readonly type: string; readonly text: string }[];
}

function list(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail("INVALID_POLICY", path, "expected an array");
  return value;
}

function presentation(value: unknown, path: string): NonNullable<VisitorPolicy["presentation"]> {
  const { voice, media } = exact(value, ["voice", "media"], [], path, "INVALID_POLICY");
  if (typeof voice !== "string" || !voice.trim())
    fail("INVALID_POLICY", `${path}.voice`, "expected a nonblank narrator voice");
  const allowed = list(media, `${path}.media`).map((item, i) => {
    if (item !== "text" && item !== "image" && item !== "audio")
      fail("INVALID_POLICY", `${path}.media[${i}]`, "expected text, image or audio");
    return item;
  });
  if (!allowed.includes("text")) fail("INVALID_POLICY", `${path}.media`, "text is required");
  return { voice, media: allowed };
}

function mediaKinds(value: unknown, path: string): readonly MediaKind[] {
  const kinds = list(value, path).map((item, i) => {
    if (!MEDIA_KINDS.includes(item as MediaKind))
      fail("INVALID_POLICY", `${path}[${i}]`, `expected one of ${MEDIA_KINDS.join(", ")}`);
    return item as MediaKind;
  });
  if (new Set(kinds).size !== kinds.length) fail("INVALID_POLICY", path, "duplicate media kind");
  return kinds;
}

function unique(value: unknown, path: string, seen: Set<string>): string {
  const key = text(value, path, "INVALID_POLICY");
  if (seen.has(key)) fail("INVALID_POLICY", path, "duplicate visitor policy key");
  seen.add(key);
  return key;
}

function actionList<T extends string>(value: unknown, path: string, allowed: readonly T[]): T[] {
  const entries = list(value, path);
  if (!entries.length) fail("INVALID_POLICY", path, "expected at least one action");
  const seen = new Set<string>();
  return entries.map((item, i) => {
    const at = `${path}[${i}]`;
    const name = unique(item, at, seen);
    const use = allowed.find((verb) => verb === name);
    if (!use) fail("INVALID_POLICY", at, "unknown action or action unavailable on this target");
    return use;
  });
}

function description(record: Rec, path: string, ids: Set<string>): Description {
  const id = unique(record.id, `${path}.id`, ids);
  const name = text(record.name, `${path}.name`, "INVALID_POLICY");
  if (Object.hasOwn(record, "proper") && record.proper !== true)
    fail(
      "INVALID_POLICY",
      `${path}.proper`,
      "expected true; omit proper for a name that is not proper",
    );
  const proper = record.proper === true ? (true as const) : undefined;
  const article = Object.hasOwn(record, "article")
    ? text(record.article, `${path}.article`, "INVALID_POLICY")
    : undefined;
  if (proper && article !== undefined)
    fail("INVALID_POLICY", `${path}.article`, "a proper name takes no article");
  return {
    id,
    name,
    ...(proper && { proper }),
    ...(article !== undefined && { article }),
    description: text(record.description, `${path}.description`, "INVALID_POLICY"),
  };
}

// Said aloud as one line of visitor speech, which the runtime takes up to 512 characters of.
const SPOKEN_LINE_LIMIT = 500;

function spokenLine(value: unknown, path: string): string {
  const line = text(value, path, "INVALID_POLICY");
  if (line.trim() === "" || line.length > SPOKEN_LINE_LIMIT || line.includes("\u0000"))
    fail("INVALID_POLICY", path, `expected 1 to ${SPOKEN_LINE_LIMIT} characters`);
  return line;
}

function carrying(value: unknown, path: string): true {
  if (value !== true)
    fail("INVALID_POLICY", `${path}.carrying`, "expected true; omit carrying otherwise");
  return true;
}

function maximumPlayers(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 1024)
    return fail("INVALID_POLICY", path, "expected an integer from 1 to 1024");
  return value;
}

/** Decision (issue 2166): no act takes longer than the longest wait, a day. */
const LONGEST_ACT_MS = 86_400_000;
/** Decision (issue 2166): each step of a wait reads the whole list, so a pack marks at most 64. */
const ROUSING_LIMIT = 64;

function actLengths(value: unknown, path: string): Readonly<Record<string, number>> {
  if (!isRecord(value)) return fail("INVALID_POLICY", path, "expected an object of act lengths");
  return Object.fromEntries(
    Object.entries(value).map(([kind, length]) => {
      if (
        typeof length !== "number" ||
        !Number.isInteger(length) ||
        length < 0 ||
        length > LONGEST_ACT_MS
      )
        fail(
          "INVALID_POLICY",
          `${path}.${kind}`,
          `expected an integer from 0 to ${LONGEST_ACT_MS}`,
        );
      return [kind, length as number];
    }),
  );
}

function rousing(value: unknown, path: string): readonly RousingEvent[] {
  const marks = list(value, path);
  if (marks.length > ROUSING_LIMIT)
    fail("INVALID_POLICY", path, `expected at most ${ROUSING_LIMIT} rousing events`);
  return marks.map((raw, i) => {
    const at = `${path}[${i}]`;
    const mark = exact(raw, ["event", "text"], ["when"], at, "INVALID_POLICY");
    const event = text(mark.event, `${at}.event`, "INVALID_POLICY");
    const told = spokenLine(mark.text, `${at}.text`);
    if (!Object.hasOwn(mark, "when")) return { event, text: told };
    if (!isRecord(mark.when))
      return fail("INVALID_POLICY", `${at}.when`, "expected an object of payload fields");
    const when = Object.entries(mark.when).map(([field, held]) => {
      if (typeof held !== "string" && typeof held !== "number" && typeof held !== "boolean")
        fail("INVALID_POLICY", `${at}.when.${field}`, "expected a text, a number or a boolean");
      return [field, held as string | number | boolean] as const;
    });
    return { event, text: told, when: Object.fromEntries(when) };
  });
}

function flag(value: unknown, path: string) {
  if (typeof value !== "boolean") fail("INVALID_POLICY", path, "expected a boolean");
  return value;
}

function discovery(value: unknown, path: string): "listen" | "touch" {
  if (value !== "listen" && value !== "touch")
    fail("INVALID_POLICY", path, "expected listen or touch");
  return value;
}

function roomList(value: unknown, path: string, rooms: ReadonlySet<string>) {
  const seen = new Set<string>();
  return list(value, path).map((item, i) => {
    const at = `${path}[${i}]`;
    const id = unique(item, at, seen);
    if (!rooms.has(id)) fail("INVALID_POLICY", at, "expected an eligible visitor space");
    return id;
  });
}

function directions(value: unknown, path: string, exits: ReadonlySet<string>) {
  if (!isRecord(value)) fail("INVALID_POLICY", path, "expected exit names and phrases");
  return Object.fromEntries(
    Object.keys(value)
      .sort(compareText)
      .map((name) => {
        const at = `${path}.${name}`;
        if (!exits.has(name)) fail("INVALID_POLICY", at, "expected a listed exit name");
        return [name, text(value[name], at, "INVALID_POLICY")];
      }),
  );
}

function sounds(
  value: unknown,
  path: string,
  rooms: ReadonlySet<string>,
  entities: ReadonlySet<string>,
  spaces: VisitorPolicy["spaces"],
): StandingSound[] {
  const exits = new Set(spaces.flatMap((space) => space.exits.map((exit) => exit.name)));
  const ids = new Set<string>();
  return list(value, path).map((item, i) => {
    const at = `${path}[${i}]`;
    const sound = exact(
      item,
      ["id", "radius", "description", "stopped", "returned"],
      ["spaceId", "entityId", "silentWhenBurningIn", "silentWhenLit", "fromByExit"],
      at,
      "INVALID_POLICY",
    );
    const mobile = Object.hasOwn(sound, "entityId");
    if (mobile === Object.hasOwn(sound, "spaceId"))
      fail("INVALID_POLICY", at, "expected exactly one of spaceId and entityId");
    const key = mobile ? "entityId" : "spaceId";
    const source = text(sound[key], `${at}.${key}`, "INVALID_POLICY");
    if (!(mobile ? entities : rooms).has(source))
      fail("INVALID_POLICY", `${at}.${key}`, "expected a listed sound source");
    return {
      id: unique(sound.id, `${at}.id`, ids),
      ...(mobile ? { entityId: source } : { spaceId: source }),
      radius: nonNegativeInteger(sound.radius, `${at}.radius`, "INVALID_POLICY"),
      ...(Object.hasOwn(sound, "silentWhenBurningIn")
        ? {
            silentWhenBurningIn: roomList(
              sound.silentWhenBurningIn,
              `${at}.silentWhenBurningIn`,
              rooms,
            ),
          }
        : {}),
      ...(Object.hasOwn(sound, "silentWhenLit")
        ? { silentWhenLit: flag(sound.silentWhenLit, `${at}.silentWhenLit`) }
        : {}),
      ...(Object.hasOwn(sound, "fromByExit")
        ? { fromByExit: directions(sound.fromByExit, `${at}.fromByExit`, exits) }
        : {}),
      description: text(sound.description, `${at}.description`, "INVALID_POLICY"),
      stopped: text(sound.stopped, `${at}.stopped`, "INVALID_POLICY"),
      returned: text(sound.returned, `${at}.returned`, "INVALID_POLICY"),
    };
  });
}

function stateConditions(
  value: unknown,
  path: string,
  entities: readonly VisitorEntity[],
  standingSounds: readonly StandingSound[],
): StateCondition[] {
  const targets = new Map(entities.map((entity) => [entity.id, entity]));
  const soundIds = new Set(standingSounds.map((sound) => sound.id));
  const seen = new Set<string>();
  return list(value, path).map((item, i) => {
    const at = `${path}[${i}]`;
    const row = exact(
      item,
      ["entityId", "state", "reason"],
      ["actions", "dark", "soundId"],
      at,
      "INVALID_POLICY",
    );
    const entityId = text(row.entityId, `${at}.entityId`, "INVALID_POLICY");
    const target = targets.get(entityId);
    if (!target) fail("INVALID_POLICY", `${at}.entityId`, "expected a listed entity");
    const state = states.find((name) => name === row.state);
    if (!state) fail("INVALID_POLICY", `${at}.state`, "unknown visitor state");
    if (state === "found" && !target.discoverBy)
      fail("INVALID_POLICY", `${at}.state`, "found requires discoverBy");
    unique(`${state}:${entityId}`, at, seen);
    const soundId = Object.hasOwn(row, "soundId")
      ? text(row.soundId, `${at}.soundId`, "INVALID_POLICY")
      : undefined;
    if (soundId && !soundIds.has(soundId))
      fail("INVALID_POLICY", `${at}.soundId`, "expected a listed standing sound");
    const reason = text(row.reason, `${at}.reason`, "INVALID_POLICY");
    if (reason.includes("\0") || /\p{Cs}/u.test(reason))
      fail("INVALID_POLICY", `${at}.reason`, "jsonb holds no NUL or unpaired surrogate");
    return {
      entityId,
      state,
      ...(Object.hasOwn(row, "actions")
        ? { actions: actionList(row.actions, `${at}.actions`, actions) }
        : {}),
      ...(Object.hasOwn(row, "dark") ? { dark: flag(row.dark, `${at}.dark`) } : {}),
      ...(soundId && { soundId }),
      reason,
    };
  });
}

function checkPassages(spaces: VisitorPolicy["spaces"], path: string) {
  const routes = new Map(
    spaces.map((room) => [room.id, new Map(room.exits.map((exit) => [exit.name, exit]))]),
  );
  const pairs = new Map<VisitorExit, VisitorExit>();
  const open = new Set(spaces.flatMap((room) => (room.denyEntry === undefined ? [room.id] : [])));
  spaces.forEach((space, i) => {
    space.exits.forEach((exit, j) => {
      const at = `${path}.spaces[${i}].exits[${j}]`;
      const destination = routes.get(exit.to);
      if (!destination)
        fail("INVALID_POLICY", `${at}.to`, "exit must lead to a listed visitor space");
      // A way that takes two leaves nobody stranded: one person alone can always come back, and
      // the one left behind can always leave, into a place that lets them in.
      const alone = (way: VisitorExit) => !way.way?.high && !way.way?.steady;
      const out = (way: VisitorExit) => alone(way) && open.has(way.to);
      if (
        !alone(exit) &&
        (!space.exits.some(out) ||
          ![...destination.values()].some((back) => back.to === space.id && alone(back)))
      )
        fail(
          "INVALID_POLICY",
          `${at}.way`,
          "a high or steady way needs a way out and a way back that one person can take alone",
        );
      if (exit.reverse === undefined) return;
      const back = destination.get(exit.reverse);
      if (
        !back ||
        back.to !== space.id ||
        (back.reverse !== undefined && back.reverse !== exit.name) ||
        (pairs.has(back) && pairs.get(back) !== exit)
      )
        fail("INVALID_POLICY", `${at}.reverse`, "expected an unambiguous return exit");
      pairs.set(exit, back);
      pairs.set(back, exit);
    });
  });
}

function parseNarrator(value: unknown, path: string): Narrator {
  try {
    return decodeNarrator(value, path);
  } catch (error) {
    if (!(error instanceof ContractDecodeError)) throw error;
    fail("INVALID_POLICY", error.path, error.message);
  }
}

function manner(value: unknown, path: string): VisitorManner {
  const raw = exact(value, [], ["wants", "keeps", "heeds"], path, "INVALID_POLICY");
  const things = (key: "wants" | "keeps") => {
    const seen = new Set<string>();
    return Object.hasOwn(raw, key)
      ? {
          [key]: list(raw[key], `${path}.${key}`).map((id, i) =>
            unique(id, `${path}.${key}[${i}]`, seen),
          ),
        }
      : {};
  };
  return {
    ...things("wants"),
    ...things("keeps"),
    ...(Object.hasOwn(raw, "heeds") && {
      heeds: actionList(raw.heeds, `${path}.heeds`, ASKED_ACTS),
    }),
  };
}

/** Parse installed policy bytes after decodeResource. Pack validation checks manifest references. */
export function parseVisitorPolicy(value: unknown, path = "visitorPolicy"): VisitorPolicy {
  const policy = exact(
    value,
    ["type", "schemaVersion", "entrySpaceId", "spaces", "entities"],
    [
      "opening",
      "sharedGuests",
      "maximumPlayers",
      "actLengths",
      "rousing",
      "carrying",
      "mobility",
      "commons",
      "games",
      "knowHow",
      "tiredness",
      "eventPhrasing",
      "standingSounds",
      "stateConditions",
      "game",
      "presentation",
      "narrator",
      "gazette",
      "allowedMedia",
      "guestMedia",
      "bringing",
    ],
    path,
    "INVALID_POLICY",
  );
  if (policy.type !== VISITOR_POLICY_TYPE)
    fail("INVALID_POLICY", `${path}.type`, "expected visitor policy");
  if (policy.schemaVersion !== 1)
    fail("INVALID_POLICY", `${path}.schemaVersion`, "expected visitor policy schema version 1");
  const entrySpaceId = text(policy.entrySpaceId, `${path}.entrySpaceId`, "INVALID_POLICY");
  const opening = Object.hasOwn(policy, "opening")
    ? text(policy.opening, `${path}.opening`, "INVALID_POLICY")
    : undefined;
  // The scene protocol's 512-character cap on spoken text.
  if (opening !== undefined && opening.length > 512)
    fail("INVALID_POLICY", `${path}.opening`, "expected at most 512 characters");
  let gazette: VisitorPolicy["gazette"];
  if (Object.hasOwn(policy, "gazette")) {
    const at = `${path}.gazette`;
    const raw = exact(policy.gazette, ["name", "masthead"], [], at, "INVALID_POLICY");
    const name = text(raw.name, `${at}.name`, "INVALID_POLICY");
    if (name.length > 80) fail("INVALID_POLICY", `${at}.name`, "expected at most 80 characters");
    const masthead = text(raw.masthead, `${at}.masthead`, "INVALID_POLICY");
    if (masthead.length > 200)
      fail("INVALID_POLICY", `${at}.masthead`, "expected at most 200 characters");
    gazette = { name, masthead };
  }
  const sharedGuests = Object.hasOwn(policy, "sharedGuests")
    ? flag(policy.sharedGuests, `${path}.sharedGuests`)
    : undefined;
  const fields = ["id", "name", "description"];
  const spaceIds = new Set<string>();
  const spaces = list(policy.spaces, `${path}.spaces`).map((raw, i) => {
    const at = `${path}.spaces[${i}]`;
    const space = exact(
      raw,
      [...fields, "exits"],
      ["denyEntry", "dark", "lights", "proper", "article"],
      at,
      "INVALID_POLICY",
    );
    const names = new Set<string>();
    const exits = list(space.exits, `${at}.exits`).map((item, j) => {
      const loc = `${at}.exits[${j}]`;
      const exit = exact(item, ["name", "to"], ["lit", "reverse", "way"], loc, "INVALID_POLICY");
      return {
        ...(Object.hasOwn(exit, "way") ? { way: way(exit.way, `${loc}.way`) } : {}),
        ...(Object.hasOwn(exit, "lit") ? { lit: flag(exit.lit, `${loc}.lit`) } : {}),
        ...(Object.hasOwn(exit, "reverse")
          ? { reverse: text(exit.reverse, `${loc}.reverse`, "INVALID_POLICY") }
          : {}),
        name: unique(exit.name, `${loc}.name`, names),
        to: text(exit.to, `${loc}.to`, "INVALID_POLICY"),
      };
    });
    return {
      ...description(space, at, spaceIds),
      ...(Object.hasOwn(space, "denyEntry")
        ? { denyEntry: text(space.denyEntry, `${at}.denyEntry`, "INVALID_POLICY") }
        : {}),
      exits,
      ...(Object.hasOwn(space, "dark") ? { dark: flag(space.dark, `${at}.dark`) } : {}),
      ...(Object.hasOwn(space, "lights")
        ? {
            lights: roomList(
              space.lights,
              `${at}.lights`,
              new Set(exits.map((exit) => exit.to).filter((id) => id !== space.id)),
            ),
          }
        : {}),
    };
  });
  if (!spaces.some((space) => space.id === entrySpaceId && space.denyEntry === undefined))
    fail("INVALID_POLICY", `${path}.entrySpaceId`, "entry must name an open visitor space");
  checkPassages(spaces, path);
  const entityIds = new Set<string>();
  const entities = list(policy.entities, `${path}.entities`).map((raw, i) => {
    const at = `${path}.entities[${i}]`;
    const entity = exact(
      raw,
      fields,
      [
        "toolUses",
        "targetUses",
        "visitorUses",
        "irreversible",
        "irreversibleUses",
        "light",
        "discoverBy",
        "group",
        "proper",
        "article",
        "media",
        "unavailable",
        "manner",
      ],
      at,
      "INVALID_POLICY",
    );
    const targetUses = Object.hasOwn(entity, "targetUses")
      ? actionList(entity.targetUses, `${at}.targetUses`, uses)
      : undefined;
    return {
      ...description(entity, at, entityIds),
      ...(Object.hasOwn(entity, "light") ? { light: flag(entity.light, `${at}.light`) } : {}),
      ...(Object.hasOwn(entity, "discoverBy")
        ? { discoverBy: discovery(entity.discoverBy, `${at}.discoverBy`) }
        : {}),
      ...(Object.hasOwn(entity, "group")
        ? { group: text(entity.group, `${at}.group`, "INVALID_POLICY") }
        : {}),
      ...(Object.hasOwn(entity, "toolUses")
        ? { toolUses: actionList(entity.toolUses, `${at}.toolUses`, uses) }
        : {}),
      ...(targetUses ? { targetUses } : {}),
      ...(Object.hasOwn(entity, "irreversible")
        ? { irreversible: flag(entity.irreversible, `${at}.irreversible`) }
        : {}),
      ...(Object.hasOwn(entity, "irreversibleUses")
        ? {
            irreversibleUses: actionList(
              entity.irreversibleUses,
              `${at}.irreversibleUses`,
              targetUses ?? [],
            ),
          }
        : {}),
      ...(Object.hasOwn(entity, "visitorUses")
        ? { visitorUses: actionList(entity.visitorUses, `${at}.visitorUses`, targetUses ?? []) }
        : {}),
      ...(Object.hasOwn(entity, "media")
        ? { media: foundMedia(entity.media, `${at}.media`, String(entity.id)) }
        : {}),
      ...(Object.hasOwn(entity, "unavailable")
        ? { unavailable: spokenLine(entity.unavailable, `${at}.unavailable`) }
        : {}),
      ...(Object.hasOwn(entity, "manner") ? { manner: manner(entity.manner, `${at}.manner`) } : {}),
    };
  });
  // One asset id is one file: whatever opens by it must be the same for every thing that has it.
  const carried = new Map<string, VisitorEntity>();
  entities.forEach((entity, i) => {
    const { assetId, file, kind } = entity.media ?? {};
    if (assetId === undefined) return;
    const other = carried.get(assetId) ?? entity;
    carried.set(assetId, other);
    const its = other.media!;
    if (its.file !== file || (file !== undefined && its.kind !== kind))
      fail(
        "INVALID_POLICY",
        `${path}.entities[${i}].media.file`,
        `"${entity.id}" and "${other.id}" share an asset id but not the same file and kind: ${file ?? "no file"}, ${its.file ?? "no file"}`,
      );
  });
  entities.forEach((entity, i) => {
    const playerId = entity.media?.playerId;
    if (playerId !== undefined && (playerId === entity.id || !entityIds.has(playerId)))
      fail("INVALID_POLICY", `${path}.entities[${i}].media.playerId`, "expected another entity");
  });
  if (entities.some((entity) => entity.discoverBy || entity.group)) {
    entities.forEach((entity, i) => {
      for (const key of ["id", "name", "group"] as const) {
        const value = entity[key];
        if (value?.startsWith("visitor-object-") || value?.startsWith("visitor-group-"))
          fail("INVALID_POLICY", `${path}.entities[${i}].${key}`, "reserved visitor handle prefix");
      }
    });
  }
  const types = new Set<string>();
  const eventPhrasing = Object.hasOwn(policy, "eventPhrasing")
    ? list(policy.eventPhrasing, `${path}.eventPhrasing`).map((raw, i) => {
        const at = `${path}.eventPhrasing[${i}]`;
        const phrase = exact(raw, ["type", "text"], [], at, "INVALID_POLICY");
        const type = unique(phrase.type, `${at}.type`, types);
        const wording = text(phrase.text, `${at}.text`, "INVALID_POLICY");
        validatePhrase(wording, `${at}.text`);
        return { type, text: wording };
      })
    : undefined;
  const standingSounds = Object.hasOwn(policy, "standingSounds")
    ? sounds(policy.standingSounds, `${path}.standingSounds`, spaceIds, entityIds, spaces)
    : undefined;
  const parsed: VisitorPolicy = {
    type: VISITOR_POLICY_TYPE,
    schemaVersion: 1,
    entrySpaceId,
    ...(opening !== undefined && { opening }),
    ...(sharedGuests !== undefined && { sharedGuests }),
    ...(Object.hasOwn(policy, "maximumPlayers") && {
      maximumPlayers: maximumPlayers(policy.maximumPlayers, `${path}.maximumPlayers`),
    }),
    ...(Object.hasOwn(policy, "actLengths") && {
      actLengths: actLengths(policy.actLengths, `${path}.actLengths`),
    }),
    ...(Object.hasOwn(policy, "rousing") && {
      rousing: rousing(policy.rousing, `${path}.rousing`),
    }),
    ...(Object.hasOwn(policy, "carrying") && { carrying: carrying(policy.carrying, path) }),
    spaces,
    entities,
    ...(Object.hasOwn(policy, "presentation")
      ? { presentation: presentation(policy.presentation, `${path}.presentation`) }
      : {}),
    ...(Object.hasOwn(policy, "allowedMedia")
      ? { allowedMedia: mediaKinds(policy.allowedMedia, `${path}.allowedMedia`) }
      : {}),
    ...(Object.hasOwn(policy, "guestMedia")
      ? { guestMedia: mediaKinds(policy.guestMedia, `${path}.guestMedia`) }
      : {}),
    ...(standingSounds && { standingSounds }),
    ...(Object.hasOwn(policy, "narrator")
      ? { narrator: parseNarrator(policy.narrator, `${path}.narrator`) }
      : {}),
    ...(gazette !== undefined && { gazette }),
    ...(Object.hasOwn(policy, "bringing") && { bringing: parseBringing(policy.bringing, path) }),
    ...(Object.hasOwn(policy, "stateConditions")
      ? {
          stateConditions: stateConditions(
            policy.stateConditions,
            `${path}.stateConditions`,
            entities,
            standingSounds ?? [],
          ),
        }
      : {}),
    ...(Object.hasOwn(policy, "game")
      ? {
          game: parseGame(
            policy.game,
            `${path}.game`,
            spaceIds,
            entityIds,
            new Set(standingSounds?.map((sound) => sound.id)),
            { spaces, entities, entrySpaceId },
          ),
        }
      : {}),
    ...(Object.hasOwn(policy, "mobility")
      ? { mobility: parseVisitorMobility(policy.mobility, `${path}.mobility`, spaceIds, entityIds) }
      : {}),
    ...(Object.hasOwn(policy, "commons")
      ? { commons: parseCommonsPolicy(policy.commons, `${path}.commons`, spaces, entrySpaceId) }
      : {}),
    ...(Object.hasOwn(policy, "games")
      ? { games: parseGames(policy.games, `${path}.games`, spaceIds, entityIds) }
      : {}),
    ...(Object.hasOwn(policy, "knowHow") && {
      knowHow: parseKnowHow(policy.knowHow, `${path}.knowHow`, entityIds),
    }),
    ...(Object.hasOwn(policy, "tiredness") && {
      tiredness: parseTiredness(policy.tiredness, `${path}.tiredness`),
    }),
    ...(eventPhrasing === undefined ? {} : { eventPhrasing }),
  };
  const kinds = new Set(parsed.mobility?.archetypes.map(({ id }) => id));
  entities.forEach(({ manner }, i) => {
    for (const key of ["wants", "keeps"] as const)
      manner?.[key]?.forEach((id, j) => {
        if (!entityIds.has(id) && !kinds.has(id))
          fail(
            "INVALID_POLICY",
            `${path}.entities[${i}].manner.${key}[${j}]`,
            "expected a visitor entity or a mobility archetype",
          );
      });
  });
  // A mobility binding can make a character's entity something a visitor could move.
  parsed.game?.characters?.forEach((character, i) => {
    const entity = parsed.entities.find((item) => item.id === character.id)!;
    const why = characterEntityMovable(entity, parsed.mobility?.bindings);
    if (why)
      fail(
        "INVALID_POLICY",
        `${path}.game.characters[${i}].id`,
        movableCharacterMessage(entity, why),
      );
  });
  return deepFreeze<VisitorPolicy>(parsed);
}
