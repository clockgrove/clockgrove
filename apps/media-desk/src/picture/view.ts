// The one record a picture and its alt text are made from: what this visitor perceives now, and
// what changed since their last look, taken only from the answers the game gave this visitor.
import {
  decodePrivateGameAnswer,
  idsShown,
  type PrivateGameAnswer,
  sameVisitor,
} from "@clockgrove/client";

export type Light = PrivateGameAnswer["light"];

export interface SeenThing {
  readonly id: string;
  readonly name: string;
  /** Only for a light: whether it burns for this visitor. */
  readonly lit?: boolean;
  /** In none of the visitor's earlier answers; never set when those are not all known. */
  readonly new?: true;
}

export interface SeenPerson {
  readonly id: string;
  readonly name: string;
  readonly kind: "visitor" | "inhabitant";
  readonly new?: true;
}

export interface Way {
  readonly exit: string;
  /** The place the way leads to, when the answer names it. */
  readonly to?: string;
}

export interface View {
  readonly place: string;
  readonly light: Light;
  readonly ways: readonly Way[];
  readonly things: readonly SeenThing[];
  readonly carried: readonly SeenThing[];
  readonly people: readonly SeenPerson[];
  /** Absent on a first look. */
  readonly since?: {
    /** The visitor changed place since the last look. */
    readonly moved?: true;
    /** The place they left, when it was lit: a dark place's name tells nothing. */
    readonly from?: string;
    /** The light of the last look, when it changed. */
    readonly light?: Light;
    /** Lights seen or carried both then and now whose burning changed. */
    readonly relit: readonly {
      readonly id: string;
      readonly name: string;
      readonly lit: boolean;
    }[];
    /** Things in view, or found by touch, then and carried now. */
    readonly taken: readonly { readonly id: string; readonly name: string }[];
    /** Things carried then and in view now. */
    readonly dropped: readonly { readonly id: string; readonly name: string }[];
    /** Things carried now that the last look showed nowhere. */
    readonly gained: readonly { readonly id: string; readonly name: string }[];
    /** Things in view now that were neither in view nor carried then; none after a move. */
    readonly appeared: readonly { readonly id: string; readonly name: string }[];
    /** Things seen or carried then and neither now. */
    readonly gone: readonly { readonly id: string; readonly name: string }[];
    /** People present then and not now. */
    readonly left: readonly { readonly id: string; readonly name: string }[];
    /** People present now and not then; none after a move. */
    readonly joined: readonly { readonly id: string; readonly name: string }[];
  };
}

/** Decodes one answer as the client SDK does; anything else is not an answer a guest gets. */
export function decodeAnswer(value: unknown): PrivateGameAnswer {
  return decodePrivateGameAnswer(value, "answer");
}

/**
 * A hidden or grouped thing goes by its own handle once found, and in the light by its group's, two
 * prefixes the pack format reserves (packages/world-pack-sdk/docs/visitors.md). No answer says which
 * group a thing is of, so a handle of one form may stand for a thing known by the other.
 */
const FORMS = ["visitor-object-", "visitor-group-"] as const;
function mayBeAmong(ids: Iterable<string>): (entry: { id: string }) => boolean {
  const all = new Set(ids);
  const [own, group] = FORMS.map((form) => [...all].some((id) => id.startsWith(form)));
  return ({ id }) =>
    all.has(id) || (id.startsWith(FORMS[0]) && !!group) || (id.startsWith(FORMS[1]) && !!own);
}

function thing(
  entry: { id: string; name: string; lit?: boolean },
  isNew: (entry: { id: string }) => boolean,
): SeenThing {
  return {
    id: entry.id,
    name: entry.name,
    ...(entry.lit === undefined ? {} : { lit: entry.lit }),
    ...(isNew(entry) ? { new: true as const } : {}),
  };
}

interface Now {
  place: string;
  light: Light;
  moves: number | undefined;
  things: { id: string; name: string; lit?: boolean }[];
  carried: { id: string; name: string; lit?: boolean }[];
  people: PrivateGameAnswer["people"];
}

function now(answer: PrivateGameAnswer): Now | undefined {
  const { look } = answer;
  if (!look.ok) return undefined;
  const self = new Set([answer.guestId, ...(look.selfId === undefined ? [] : [look.selfId])]);
  return {
    place: look.name,
    light: answer.light,
    moves: answer.moves,
    things: [...look.entities],
    carried: [...answer.inventory],
    people: answer.people.filter((person) => !self.has(person.id)),
  };
}

interface Named {
  readonly id: string;
  readonly name: string;
}
const named = ({ id, name }: Named) => ({ id, name });

/** `entries` less one for each of `others` with the same id: a group's things share a handle. */
function without<T extends Named>(entries: readonly T[], others: readonly Named[]): T[] {
  const left = others.map(({ id }) => id);
  return entries.filter(({ id }) => {
    const at = left.indexOf(id);
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
}

/** Each handle once, burning when anything shown under it burns; things that are no light omitted. */
function burning(entries: Now["things"]): Map<string, { name: string; lit: boolean }> {
  const lights = new Map<string, { name: string; lit: boolean }>();
  for (const { id, name, lit } of entries)
    if (lit !== undefined) lights.set(id, { name, lit: lit || lights.get(id)?.lit === true });
  return lights;
}

/**
 * Builds the record from this visitor's answer now and, when there is one, their answer before and
 * `seen`, the ids of the things and people all their earlier answers showed: a thing or person is
 * new only when none of those holds it, or may hold it by its other handle. Without `seen` the history is unknown, so nothing is marked
 * new. Undefined when the answer shows no place (the look failed).
 */
export function buildView(
  answer: PrivateGameAnswer,
  before?: PrivateGameAnswer,
  seen?: readonly string[],
): View | undefined {
  const current = now(answer);
  if (current === undefined || current.place.trim() === "") return undefined;
  if (before !== undefined && !sameVisitor(before, answer))
    throw new Error("The answer before belongs to another visitor or game");
  const last = before === undefined ? undefined : now(before);
  const known =
    before === undefined || seen === undefined
      ? () => true
      : mayBeAmong([...seen, ...idsShown(before)]);
  const isNew = (entry: { id: string }) => !known(entry);
  const look = answer.look as Extract<PrivateGameAnswer["look"], { ok: true }>;
  const view: View = {
    place: current.place,
    light: current.light,
    ways: look.exits.map((exit) => ({
      exit: exit.name,
      ...(exit.destination === undefined ? {} : { to: exit.destination }),
    })),
    things: current.things.map((entry) => thing(entry, isNew)),
    carried: current.carried.map((entry) => thing(entry, isNew)),
    people: current.people.map((person) => ({
      id: person.id,
      name: person.name,
      kind: person.kind,
      ...(isNew(person) ? { new: true as const } : {}),
    })),
  };
  if (last === undefined) return view;
  const present = new Set(current.people.map(({ id }) => id));
  const litBefore = burning([...last.things, ...last.carried]);
  const relit = [...burning([...current.things, ...current.carried])].flatMap(
    ([id, { name, lit }]) =>
      litBefore.has(id) && litBefore.get(id)?.lit !== lit ? [{ id, name, lit }] : [],
  );
  const among = (entries: readonly { id: string }[]) => {
    const ids = new Set(entries.map(({ id }) => id));
    return ({ id }: { id: string }) => ids.has(id);
  };
  const not = (test: (entry: { id: string }) => boolean) => (entry: { id: string }) => !test(entry);
  // In the dark every place is named alike, so a private game's count of moves decides.
  const moved =
    last.moves !== undefined && current.moves !== undefined
      ? last.moves !== current.moves
      : last.place !== current.place;
  // Only a move or the light changes which handle a thing goes by; the line then says that change,
  // and what may be the same thing under its other handle is not said to have come or gone.
  const same = (entries: readonly Named[]) =>
    moved || (last.light === "dark") !== (current.light === "dark")
      ? mayBeAmong(entries.map(({ id }) => id))
      : among(entries);
  // What the hands hold more or fewer of than before.
  const more = without(current.carried, last.carried);
  const fewer = without(last.carried, current.carried);
  const came = more.filter(not(same(fewer)));
  const reachable = among([...last.things, ...(before?.found ?? [])]);
  const wentDown = among(fewer);
  const shownBefore = same([...last.things, ...last.carried]);
  const shownNow = same([...current.things, ...current.carried]);
  const gone = new Map(
    [
      ...last.things.filter(not(shownNow)),
      ...fewer.filter(not(same([...current.things, ...more]))),
    ].map(({ id, name }) => [id, name]),
  );
  return {
    ...view,
    since: {
      ...(moved ? { moved: true as const } : {}),
      ...(moved && last.light !== "dark" ? { from: last.place } : {}),
      ...(last.light === current.light ? {} : { light: last.light }),
      relit,
      taken: came.filter(reachable).map(named),
      dropped: current.things.filter(wentDown).map(named),
      gained: came.filter(not(reachable)).map(named),
      appeared: moved ? [] : current.things.filter(not(shownBefore)).map(named),
      gone: [...gone].map(([id, name]) => ({ id, name })),
      left: last.people.filter(({ id }) => !present.has(id)).map(named),
      joined: moved ? [] : current.people.filter(not(among(last.people))).map(named),
    },
  };
}

/** The ids a request says earlier answers showed; throws when they are not a list of strings. */
export function decodeSeen(seen: unknown): readonly string[] | undefined {
  if (seen === undefined) return undefined;
  if (!Array.isArray(seen) || !seen.every((id: unknown) => typeof id === "string"))
    throw new Error("seen is not a list of ids");
  return seen as string[];
}
