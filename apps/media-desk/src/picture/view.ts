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

function thing(
  entry: { id: string; name: string; lit?: boolean },
  known: ReadonlySet<string> | undefined,
): SeenThing {
  return {
    id: entry.id,
    name: entry.name,
    ...(entry.lit === undefined ? {} : { lit: entry.lit }),
    ...(known === undefined || known.has(entry.id) ? {} : { new: true as const }),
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

const named = ({ id, name }: { id: string; name: string }) => ({ id, name });

/**
 * Builds the record from this visitor's answer now and, when there is one, their answer before and
 * `seen`, the ids of the things and people all their earlier answers showed: a thing or person is
 * new only when none of those holds it. Without `seen` the history is unknown, so nothing is marked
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
      ? undefined
      : new Set([...seen, ...idsShown(before)]);
  const look = answer.look as Extract<PrivateGameAnswer["look"], { ok: true }>;
  const view: View = {
    place: current.place,
    light: current.light,
    ways: look.exits.map((exit) => ({
      exit: exit.name,
      ...(exit.destination === undefined ? {} : { to: exit.destination }),
    })),
    things: current.things.map((entry) => thing(entry, known)),
    carried: current.carried.map((entry) => thing(entry, known)),
    people: current.people.map((person) => ({
      id: person.id,
      name: person.name,
      kind: person.kind,
      ...(known === undefined || known.has(person.id) ? {} : { new: true as const }),
    })),
  };
  if (last === undefined) return view;
  const held = new Set([...current.things, ...current.carried].map(({ id }) => id));
  const gone = new Map<string, string>();
  for (const entry of [...last.things, ...last.carried])
    if (!held.has(entry.id)) gone.set(entry.id, entry.name);
  const present = new Set(current.people.map(({ id }) => id));
  const litBefore = new Map(
    [...last.things, ...last.carried].flatMap(({ id, lit }) =>
      lit === undefined ? [] : [[id, lit]],
    ),
  );
  const relit = [...current.things, ...current.carried].flatMap(({ id, name, lit }) =>
    lit === undefined || !litBefore.has(id) || litBefore.get(id) === lit ? [] : [{ id, name, lit }],
  );
  const reachable = [...last.things, ...(before?.found ?? [])];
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
  return {
    ...view,
    since: {
      ...(moved ? { moved: true as const } : {}),
      ...(moved && last.light !== "dark" ? { from: last.place } : {}),
      ...(last.light === current.light ? {} : { light: last.light }),
      relit,
      taken: current.carried.filter(among(reachable)).map(named),
      dropped: current.things.filter(among(last.carried)).map(named),
      gained: current.carried.filter(not(among([...reachable, ...last.carried]))).map(named),
      appeared: moved
        ? []
        : current.things.filter(not(among([...last.things, ...last.carried]))).map(named),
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
