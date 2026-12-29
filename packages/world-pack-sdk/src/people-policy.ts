import { fail } from "./errors.js";
import { factValue } from "./facts.js";
import { uses } from "./game/acts.js";
import { type KnowHowCause, knowHowCauses } from "./game/subjects/know-how.js";
import { exact, text } from "./validation/shape.js";

const CODE = "INVALID_POLICY";

interface KnownUse {
  readonly use: (typeof uses)[number];
  readonly targetId: string;
}

/** One thing a person can know: the uses that need it, and the ways to come by it. */
export interface KnowHow {
  readonly id: string;
  /** What it is called, as it follows "how to do": "picking a simple lock". */
  readonly name: string;
  /** The uses refused to whoever does not know it. */
  readonly opens: readonly KnownUse[];
  /** Reading this script is one of the things this lesson enables. */
  readonly readsScript?: string;
  /** A lesson consisting of the words on one thing, which can be told on. */
  readonly writingIn?: string;
  /** The things it can be read in. */
  readonly readIn?: readonly string[];
  /** The act that works it out for whoever does it. */
  readonly workedOutBy?:
    | ({ readonly kind: "use" } & KnownUse)
    | { readonly kind: "act"; readonly act: string }
    | { readonly kind: "sound-stopped" | "sound-returned"; readonly soundId: string };
  readonly teaching?: "shown" | "told";
  /** The characters who know it when the world begins. */
  readonly knownBy?: readonly string[];
  /** Starting knowledge with a stated origin, one entry per additional character. */
  readonly learnedBy?: readonly { readonly actorId: string; readonly cause: KnowHowCause }[];
}

/** How work tires: each act adds `restMs` of rest needed, and none may bring it past `limit` acts. */
export interface Tiredness {
  readonly limit: number;
  readonly restMs: number;
  readonly warm?: readonly string[];
  readonly easeOnEat?: boolean;
}

// Decision: the private game's bounds, which kept what one person can know or be to a few lines.
const KNOW_HOW_LIMIT = 16;
const TIREDNESS_LIMIT = 8;
// Decision: a week, so that no one act tires anyone for longer than a story may leave them.
const MOST_REST_MS = 7 * 24 * 60 * 60 * 1000;
const NAME_LIMIT = 120;

function list(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value) || value.length === 0) fail(CODE, path, "expected at least one");
  return value;
}

function wholeNumber(value: unknown, path: string, most: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > most)
    fail(CODE, path, `expected a whole number from 1 to ${most}`);
  return value as number;
}

/** Parses the policy's `knowHow`; references must belong to this policy. */
export function parseKnowHow(
  value: unknown,
  path: string,
  entities: ReadonlySet<string>,
  sounds: ReadonlySet<string>,
): readonly KnowHow[] {
  const thing = (id: unknown, at: string) => {
    const name = text(id, at, CODE);
    if (!entities.has(name)) fail(CODE, at, "expected a visitor entity");
    return name;
  };
  const things = (ids: unknown, at: string) => {
    const named = list(ids, at).map((id, i) => thing(id, `${at}[${i}]`));
    if (new Set(named).size !== named.length) fail(CODE, at, "expected each once");
    return named;
  };
  const usedOn = ({ use, targetId }: { use?: unknown; targetId?: unknown }, at: string) => ({
    use: uses.find((one) => one === use) ?? fail(CODE, `${at}.use`, `expected ${uses.join(", ")}`),
    targetId: thing(targetId, `${at}.targetId`),
  });
  const kinds = list(value, path).map((raw, i): KnowHow => {
    const at = `${path}[${i}]`;
    const rule = exact(
      raw,
      ["id", "name", "opens"],
      ["readIn", "workedOutBy", "knownBy", "learnedBy", "teaching", "readsScript", "writingIn"],
      at,
      CODE,
    );
    const name = text(rule.name, `${at}.name`, CODE);
    if (name.length > NAME_LIMIT)
      fail(CODE, `${at}.name`, `expected at most ${NAME_LIMIT} characters`);
    const readsScript = Object.hasOwn(rule, "readsScript")
      ? text(rule.readsScript, at + ".readsScript", CODE)
      : undefined;
    if (readsScript && factValue("script", readsScript) === undefined)
      fail(CODE, at + ".readsScript", "expected a script phrase");
    const writingIn = Object.hasOwn(rule, "writingIn")
      ? thing(rule.writingIn, at + ".writingIn")
      : undefined;
    if (
      writingIn &&
      (readsScript ||
        rule.readIn ||
        rule.workedOutBy ||
        rule.knownBy ||
        rule.learnedBy ||
        (rule.teaching && rule.teaching !== "told"))
    )
      fail(CODE, at, "a written message can only be read there or told");
    const opens =
      (readsScript || writingIn) && Array.isArray(rule.opens)
        ? rule.opens
        : list(rule.opens, at + ".opens");
    let workedOutBy: KnowHow["workedOutBy"];
    if (Object.hasOwn(rule, "workedOutBy")) {
      const where = `${at}.workedOutBy`;
      const { kind } = exact(
        rule.workedOutBy,
        ["kind"],
        ["use", "targetId", "act", "soundId"],
        where,
        CODE,
      );
      if (kind === "sound-stopped" || kind === "sound-returned") {
        const done = exact(rule.workedOutBy, ["kind", "soundId"], [], where, CODE);
        const soundId = text(done.soundId, where + ".soundId", CODE);
        if (!sounds.has(soundId)) fail(CODE, where + ".soundId", "expected a standing sound");
        workedOutBy = { kind, soundId };
      } else if (kind === "act") {
        const done = exact(rule.workedOutBy, ["kind", "act"], [], where, CODE);
        workedOutBy = { kind, act: text(done.act, where + ".act", CODE) };
      } else {
        const done = exact(rule.workedOutBy, ["kind", "use", "targetId"], [], where, CODE);
        if (done.kind !== "use") fail(CODE, `${where}.kind`, "expected use");
        workedOutBy = { kind: "use", ...usedOn(done, where) };
      }
    }
    const knownBy = Object.hasOwn(rule, "knownBy")
      ? things(rule.knownBy, at + ".knownBy")
      : undefined;
    const recipients = new Set(knownBy);
    const learnedBy = Object.hasOwn(rule, "learnedBy")
      ? list(rule.learnedBy, at + ".learnedBy").map((item, j) => {
          const where = at + ".learnedBy[" + j + "]";
          const entry = exact(item, ["actorId", "cause"], [], where, CODE);
          const actorId = thing(entry.actorId, where + ".actorId");
          if (recipients.has(actorId))
            fail(CODE, where + ".actorId", "expected each starting learner once");
          recipients.add(actorId);
          const cause = knowHowCauses.find((kind) => kind === entry.cause);
          if (!cause) fail(CODE, where + ".cause", "expected taught, read or worked-out");
          return { actorId, cause };
        })
      : undefined;
    const { teaching } = rule;
    if (teaching !== undefined && teaching !== "shown" && teaching !== "told")
      fail(CODE, at + ".teaching", "expected shown or told");
    return {
      id: text(rule.id, `${at}.id`, CODE),
      name,
      ...(readsScript && { readsScript }),
      ...(writingIn && { writingIn }),
      opens: opens.map((entry, j) => {
        const where = `${at}.opens[${j}]`;
        return usedOn(exact(entry, ["use", "targetId"], [], where, CODE), where);
      }),
      ...(Object.hasOwn(rule, "readIn") && { readIn: things(rule.readIn, `${at}.readIn`) }),
      ...(teaching && { teaching }),
      ...(workedOutBy && { workedOutBy }),
      ...(knownBy && { knownBy }),
      ...(learnedBy && { learnedBy }),
    };
  });
  if (kinds.length > KNOW_HOW_LIMIT)
    fail(CODE, path, `expected 1 to ${KNOW_HOW_LIMIT} kinds of know-how`);
  if (new Set(kinds.map(({ id }) => id)).size !== kinds.length)
    fail(CODE, path, "duplicate know-how");
  return kinds;
}

export function parseTiredness(
  value: unknown,
  path: string,
  spaces: ReadonlySet<string>,
): Tiredness {
  const { limit, restMs, warm, easeOnEat } = exact(
    value,
    ["limit", "restMs"],
    ["warm", "easeOnEat"],
    path,
    CODE,
  );
  if (easeOnEat !== undefined && typeof easeOnEat !== "boolean")
    fail(CODE, path + ".easeOnEat", "expected a boolean");
  const rooms =
    warm === undefined
      ? undefined
      : list(warm, path + ".warm").map((value, i) => {
          const at = path + ".warm[" + i + "]";
          const id = text(value, at, CODE);
          if (!spaces.has(id)) fail(CODE, at, "expected a visitor space");
          return id;
        });
  if (rooms && new Set(rooms).size !== rooms.length)
    fail(CODE, path + ".warm", "expected each space once");
  return {
    ...(rooms && { warm: rooms }),
    ...(easeOnEat !== undefined && { easeOnEat }),
    limit: wholeNumber(limit, `${path}.limit`, TIREDNESS_LIMIT),
    restMs: wholeNumber(restMs, `${path}.restMs`, MOST_REST_MS),
  };
}
