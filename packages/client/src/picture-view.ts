// The one record a picture and its alt text are made from: what this visitor perceives now, and
// what changed since their last look, taken only from the answers the game gave this visitor.
import { pictureLighting } from "@clockgrove/contracts/client";
import { idsShown, sameVisitor } from "./answer-history.js";
import { decodePrivateGameAnswer, type PrivateGameAnswer } from "./private-games.js";

export type Light = PrivateGameAnswer["light"];

export interface SeenThing {
  readonly id: string;
  readonly name: string;
  /** Only for a light: whether it burns for this visitor. */
  readonly lit?: boolean;
  /** In none of the visitor's earlier answers; never set when those are not all known. */
  readonly new?: true;
  /** Only for a thing in or on another: what holds it, as the look names it. */
  readonly holder?: { readonly id: string; readonly name: string };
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

type VisibleFacts = NonNullable<PrivateGameAnswer["visibleFacts"]>;

export interface View {
  readonly spaceId?: string;
  readonly visibleFacts?: VisibleFacts;
  readonly place: string;
  readonly light: Light;
  readonly lightWords?: string;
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
    readonly lightWords?: string;
    readonly states?: readonly string[];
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
    /** Things newly carried without a preceding sighting or fresh find. */
    readonly gained: readonly { readonly id: string; readonly name: string }[];
    /** Things in view now that were neither in view nor carried then; none after a move. */
    readonly appeared: readonly { readonly id: string; readonly name: string }[];
    /** Things seen or carried then and neither now. */
    readonly gone: readonly { readonly id: string; readonly name: string }[];
    /**
     * Handles shown then and now with things in view that another thing (`by`) now holds (`now`)
     * or no longer does; without `by`, that now lie loose or no longer do. A group's things share
     * one handle, so it tells of some of them, not which.
     */
    readonly held: readonly {
      readonly id: string;
      readonly name: string;
      readonly by?: string;
      readonly now: boolean;
    }[];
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
 * prefixes the pack format reserves (packages/world-pack-sdk/docs/visitor-policy/discovery.md). No answer says which
 * group a thing is of, so a handle of one form may stand for a thing known by the other.
 */
const FORMS = ["visitor-object-", "visitor-group-"] as const;
function mayBeAmong(ids: Iterable<string>): (entry: { id: string }) => boolean {
  const all = new Set(ids);
  const [own, group] = FORMS.map((form) => [...all].some((id) => id.startsWith(form)));
  return ({ id }) =>
    all.has(id) || (id.startsWith(FORMS[0]) && !!group) || (id.startsWith(FORMS[1]) && !!own);
}

type Entry = { id: string; name: string; lit?: boolean; container?: { id: string; name: string } };

function thing(entry: Entry, isNew: (entry: { id: string }) => boolean): SeenThing {
  return {
    id: entry.id,
    name: entry.name,
    ...(entry.lit === undefined ? {} : { lit: entry.lit }),
    ...(isNew(entry) ? { new: true as const } : {}),
    ...(entry.container === undefined
      ? {}
      : { holder: { id: entry.container.id, name: entry.container.name } }),
  };
}

interface Now {
  visibleFacts: VisibleFacts;
  place: string;
  light: Light;
  moves: number | undefined;
  things: Entry[];
  carried: Entry[];
  people: PrivateGameAnswer["people"];
}

function now(answer: PrivateGameAnswer, facts?: readonly string[]): Now | undefined {
  const { look } = answer;
  if (!look.ok) return undefined;
  const self = new Set([answer.guestId, ...(look.selfId === undefined ? [] : [look.selfId])]);
  const people = answer.people.filter((person) => !self.has(person.id));
  const entries = (items: readonly Entry[]) =>
    facts && !facts.includes("lit") ? items.map(({ lit, ...item }) => item) : [...items];
  const subjects = new Set([
    "here",
    ...[...look.entities, ...answer.inventory, ...people].map(({ id }) => id),
  ]);
  return {
    visibleFacts:
      answer.light === "dark"
        ? []
        : (answer.visibleFacts ?? []).filter(
            ({ subject, fact }) => subjects.has(subject) && (!facts || facts.includes(fact)),
          ),
    place: look.name,
    light: answer.light === "lantern" ? "illuminated" : answer.light,
    moves: answer.moves,
    things: entries(look.entities),
    carried: entries(answer.inventory),
    people,
  };
}

function subjectNames(view: Pick<View, "things" | "carried" | "people" | "place">) {
  const names = new Map(
    [...view.things, ...view.carried, ...view.people].map(({ id, name }) => [id, name]),
  );
  names.set("here", view.place);
  return names;
}

/** Name each public subject beside the words its observer received. */
export function visibleLines(view: View): string[] {
  const names = subjectNames(view);
  return (view.visibleFacts ?? []).map(({ subject, words }) => `${names.get(subject)}: ${words}`);
}

function changedStates(last: Now, current: Now) {
  if (current.light === "dark" || last.light === "dark") return [];
  const names = subjectNames(current);
  const key = ({ subject, fact, value }: VisibleFacts[number]) =>
    JSON.stringify([subject, fact, value]);
  const prior = new Map(last.visibleFacts.map((entry) => [key(entry), entry]));
  const changes = [];
  const changed = new Set<string>();
  for (const entry of current.visibleFacts) {
    const previous = prior.get(key(entry));
    prior.delete(key(entry));
    if (!previous || previous.words !== entry.words) {
      changes.push(`${names.get(entry.subject)}: ${entry.words}`);
      changed.add(JSON.stringify([entry.subject, entry.fact]));
    }
  }
  for (const { subject, fact, words } of prior.values())
    if (names.has(subject) && !changed.has(JSON.stringify([subject, fact])))
      changes.push(`no longer visible at ${names.get(subject)}: ${words}`);
  return changes;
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

/** Each handle once: a group's things share one, listed once for each holder. */
const once = (entries: readonly Named[]) =>
  [...new Map(entries.map(({ id, name }) => [id, name]))].map(([id, name]) => ({ id, name }));

/**
 * Where the things of each handle shown both times lay then and lie now, when that differs: what
 * holds them, or loose. A group's things share a handle, so this says where some of them are and
 * never which. An answer names no holder the visitor has not found, so a holder counts only when
 * both answers show it. `handled` are the things put down or taken: that is said already, so only
 * a holder that differs beside others in view is added to it.
 */
function heldSince(last: Now, current: Now, handled: readonly Named[]) {
  const shows = ({ things, carried }: Now, id: string) =>
    [...things, ...carried].some((entry) => entry.id === id);
  // Each holder's name by its id; loose things under no id.
  const places = ({ things }: Now, id: string) =>
    new Map(things.flatMap((e) => (e.id === id ? [[e.container?.id, e.container?.name]] : [])));
  return once([...current.things, ...last.things]).flatMap(({ id, name }) => {
    if (!shows(last, id) || !shows(current, id)) return [];
    const [then, here] = [places(last, id), places(current, id)];
    const moved = handled.some((entry) => entry.id === id);
    if (moved && (then.size === 0 || here.size === 0)) return [];
    const differs = [
      ...[...here].flatMap(([at, by]) => (then.has(at) ? [] : [{ at, by, now: true }])),
      ...[...then].flatMap(([at, by]) => (here.has(at) ? [] : [{ at, by, now: false }])),
    ];
    const held = differs.filter(({ at }) => at !== undefined);
    // Loose or not follows from a holder that differs, or from the visitor's own hands.
    if (held.length === 0 && !moved) return differs.map(({ now }) => ({ id, name, now }));
    // Out of the one place into another: where they lie now says they left the other.
    const went = then.size === 1 && here.size === 1 && held.some(({ now }) => now);
    return held.flatMap(({ at, by, now }) =>
      (now || !went) && shows(now ? last : current, at!) ? [{ id, name, by: by!, now }] : [],
    );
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
  facts?: readonly string[],
): View | undefined {
  const current = now(answer, facts);
  if (current === undefined || current.place.trim() === "") return undefined;
  if (before !== undefined && !sameVisitor(before, answer))
    throw new Error("The answer before belongs to another visitor or game");
  const last = before === undefined ? undefined : now(before, facts);
  const known =
    before === undefined || seen === undefined
      ? () => true
      : mayBeAmong([...seen, ...idsShown(before)]);
  const isNew = (entry: { id: string }) => !known(entry);
  const look = answer.look as Extract<PrivateGameAnswer["look"], { ok: true }>;
  const view: View = {
    ...(look.spaceId && { spaceId: look.spaceId }),
    place: current.place,
    light: current.light,
    ...pictureLighting(answer),
    ...(current.visibleFacts.length && { visibleFacts: current.visibleFacts }),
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
  const renamed = moved || (last.light === "dark") !== (current.light === "dark");
  const same = (entries: readonly Named[]) =>
    renamed ? mayBeAmong(entries.map(({ id }) => id)) : among(entries);
  // What the hands hold more or fewer of than before.
  const more = without(current.carried, last.carried);
  const fewer = without(last.carried, current.carried);
  const came = more.filter(not(same(fewer)));
  // A remembered touch find in darkness is neither a sighting nor a fresh discovery.
  const visible =
    last.light === "dark" ? last.things.filter((thing) => thing.lit !== undefined) : last.things;
  const reachable = among([...visible, ...(before?.found ?? [])]);
  const wentDown = among(fewer);
  const shownBefore = same([...last.things, ...last.carried]);
  const shownNow = same([...current.things, ...current.carried]);
  const gone = [
    ...last.things.filter(not(shownNow)),
    ...fewer.filter(not(same([...current.things, ...more]))),
  ];
  const states = moved ? [] : changedStates(last, current);
  const priorLighting = before && pictureLighting(before);
  return {
    ...view,
    since: {
      ...(moved ? { moved: true as const } : {}),
      ...(moved && last.light !== "dark" ? { from: last.place } : {}),
      ...(last.light === current.light && priorLighting?.lightWords === view.lightWords
        ? {}
        : { light: last.light, ...priorLighting }),
      ...(states.length && { states }),
      relit,
      taken: came.filter(reachable).map(named),
      dropped: once(current.things.filter(wentDown)),
      gained: came.filter(not(reachable)).map(named),
      appeared: moved ? [] : once(current.things.filter(not(shownBefore))),
      gone: once(gone),
      held: renamed ? [] : heldSince(last, current, [...more, ...fewer]),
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
