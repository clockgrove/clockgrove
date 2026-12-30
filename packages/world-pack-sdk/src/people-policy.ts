import type { NamedUse } from "@clockgrove/domain";
import {
  checkGroup,
  fail,
  type KnownIds,
  type Report,
  readAll,
  readEach,
  readEntries,
  readTogether,
} from "./errors.js";
import { factValue } from "./facts.js";
import { uses } from "./game/acts.js";
import { type KnowHowCause, knowHowCauses } from "./game/subjects/know-how.js";
import { exact, text } from "./validation/shape.js";

const CODE = "INVALID_POLICY";

interface KnownUse {
  readonly use: string;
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
  sounds: KnownIds,
  tell: Report = fail,
  named: readonly NamedUse[] = [],
): readonly KnowHow[] {
  const thing = (id: unknown, at: string) => {
    const name = text(id, at, CODE);
    if (!entities.has(name)) fail(CODE, at, "expected a visitor entity");
    return name;
  };
  const things = (ids: unknown, at: string, report: Report) => {
    const named = readAll(report, list(ids, at), (id, i) => thing(id, `${at}[${i}]`));
    if (new Set(named).size !== named.length) fail(CODE, at, "expected each once");
    return named;
  };
  const usedOn = (value: unknown, keys: readonly string[], at: string) =>
    readTogether<KnownUse>((attempt, report) => {
      const { use, targetId } = exact(value, keys, [], at, CODE, report);
      const declared = named.find((one) => one.name === use);
      if (declared) {
        if (targetId !== (declared.targetId ?? declared.spaceId))
          report(CODE, at + ".targetId", "expected the declared target of " + declared.name);
        return { use: declared.name, targetId: declared.targetId ?? declared.spaceId };
      }
      const known = uses.find((one) => one === use);
      if (!known) report(CODE, `${at}.use`, `expected ${uses.join(", ")}`);
      return { use: known, targetId: attempt(() => thing(targetId, `${at}.targetId`)) };
    });
  const kinds = readEntries(tell, list(value, path), (raw, i, report): KnowHow => {
    const attempt = <T>(read: () => T) => checkGroup(report, read);
    const at = `${path}[${i}]`;
    const rule = exact(
      raw,
      ["id", "name", "opens"],
      ["readIn", "workedOutBy", "knownBy", "learnedBy", "teaching", "readsScript", "writingIn"],
      at,
      CODE,
      report,
    );
    const field = <T>(key: string, read: (value: unknown, at: string) => T) =>
      Object.hasOwn(rule, key) ? attempt(() => read(rule[key], `${at}.${key}`)) : undefined;
    const line = (value: unknown, where: string) => text(value, where, CODE);
    const name = field("name", line) ?? "";
    if (name.length > NAME_LIMIT)
      report(CODE, `${at}.name`, `expected at most ${NAME_LIMIT} characters`);
    const readsScript = field("readsScript", line);
    if (readsScript && factValue("script", readsScript) === undefined)
      report(CODE, at + ".readsScript", "expected a script phrase");
    const writingIn = field("writingIn", thing);
    if (
      writingIn &&
      (readsScript ||
        rule.readIn ||
        rule.workedOutBy ||
        rule.knownBy ||
        rule.learnedBy ||
        (rule.teaching && rule.teaching !== "told"))
    )
      report(CODE, at, "a written message can only be read there or told");
    const opens =
      field("opens", (value, where) =>
        (rule.readsScript || rule.writingIn) && Array.isArray(value) ? value : list(value, where),
      ) ?? [];
    function readCause(_: unknown, where: string): NonNullable<KnowHow["workedOutBy"]> {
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
        return { kind, soundId };
      }
      if (kind === "act") {
        const done = exact(rule.workedOutBy, ["kind", "act"], [], where, CODE);
        return { kind, act: text(done.act, where + ".act", CODE) };
      }
      if (kind !== "use") fail(CODE, `${where}.kind`, "expected use");
      return { kind, ...usedOn(rule.workedOutBy, ["kind", "use", "targetId"], where) };
    }
    const workedOutBy = field("workedOutBy", readCause);
    const knownBy = field("knownBy", (value, where) => things(value, where, report));
    const recipients = new Set(knownBy);
    const learnedBy = field("learnedBy", (value, from) =>
      readAll(report, list(value, from), (item, j) =>
        readTogether<{ actorId: string; cause: KnowHowCause }>((attempt, tell) => {
          const where = at + ".learnedBy[" + j + "]";
          const entry = exact(item, ["actorId", "cause"], [], where, CODE, tell);
          const actorId = attempt(() => thing(entry.actorId, where + ".actorId"));
          if (actorId !== undefined && recipients.has(actorId))
            tell(CODE, where + ".actorId", "expected each starting learner once");
          if (actorId !== undefined) recipients.add(actorId);
          const cause = knowHowCauses.find((kind) => kind === entry.cause);
          if (!cause) tell(CODE, where + ".cause", "expected taught, read or worked-out");
          return { actorId, cause };
        }),
      ),
    );
    const { teaching } = rule;
    const taught = teaching === "shown" || teaching === "told";
    if (teaching !== undefined && !taught) report(CODE, at + ".teaching", "expected shown or told");
    const id = field("id", line) ?? "";
    const used = attempt(() =>
      readAll(report, opens, (entry, j) => {
        const where = `${at}.opens[${j}]`;
        return usedOn(entry, ["use", "targetId"], where);
      }),
    );
    const readIn = field("readIn", (value, where) => things(value, where, report));
    return {
      id,
      name,
      ...(readsScript && { readsScript }),
      ...(writingIn && { writingIn }),
      opens: used ?? [],
      ...(readIn && { readIn }),
      ...(taught && { teaching }),
      ...(workedOutBy && { workedOutBy }),
      ...(knownBy && { knownBy }),
      ...(learnedBy && { learnedBy }),
    };
  });
  if (kinds.length > KNOW_HOW_LIMIT)
    tell(CODE, path, `expected 1 to ${KNOW_HOW_LIMIT} kinds of know-how`);
  const ids = kinds.flatMap(({ id }) => (id ? [id] : []));
  if (new Set(ids).size !== ids.length) tell(CODE, path, "duplicate know-how");
  return kinds;
}

export function parseTiredness(
  value: unknown,
  path: string,
  spaces: ReadonlySet<string>,
): Tiredness {
  return readTogether<Tiredness>((attempt, report) => {
    const needed = ["limit", "restMs"];
    const { limit, restMs, warm, easeOnEat } = exact(
      value,
      needed,
      ["warm", "easeOnEat"],
      path,
      CODE,
      report,
    );
    const eases = typeof easeOnEat === "boolean" ? easeOnEat : undefined;
    if (easeOnEat !== eases) report(CODE, path + ".easeOnEat", "expected a boolean");
    const rooms =
      warm === undefined
        ? undefined
        : attempt(() =>
            readEach(list(warm, path + ".warm"), (value, i) => {
              const at = path + ".warm[" + i + "]";
              const id = text(value, at, CODE);
              if (!spaces.has(id)) fail(CODE, at, "expected a visitor space");
              return id;
            }),
          );
    if (rooms && new Set(rooms).size !== rooms.length)
      report(CODE, path + ".warm", "expected each space once");
    return {
      ...(rooms && { warm: rooms }),
      ...(eases !== undefined && { easeOnEat: eases }),
      limit: attempt(() => wholeNumber(limit, `${path}.limit`, TIREDNESS_LIMIT)),
      restMs: attempt(() => wholeNumber(restMs, `${path}.restMs`, MOST_REST_MS)),
    };
  });
}
