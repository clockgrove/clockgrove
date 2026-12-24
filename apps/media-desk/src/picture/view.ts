// The one record a picture and its alt text are made from: what this visitor perceives now, and
// what changed since their last look, taken only from the answers the game gave this visitor.
import { decodePrivateGameAnswer, type PrivateGameAnswer } from "@clockgrove/client";

export type Light = PrivateGameAnswer["light"];

export interface SeenThing {
  readonly id: string;
  readonly name: string;
  /** Only for a light: whether it burns for this visitor. */
  readonly lit?: boolean;
  /** Not in the visitor's previous answer. */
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

export interface View {
  readonly place: string;
  readonly light: Light;
  readonly ways: readonly Way[];
  readonly things: readonly SeenThing[];
  readonly carried: readonly SeenThing[];
  readonly people: readonly SeenPerson[];
  /** Absent on a first look. */
  readonly since?: {
    /** The place of the last look, when the visitor has moved. */
    readonly from?: string;
    /** The light of the last look, when it changed. */
    readonly light?: Light;
    /** Lights seen or carried both then and now whose burning changed. */
    readonly relit: readonly {
      readonly id: string;
      readonly name: string;
      readonly lit: boolean;
    }[];
    /** Things seen or carried then and neither now. */
    readonly gone: readonly { readonly id: string; readonly name: string }[];
    /** People present then and not now. */
    readonly left: readonly { readonly id: string; readonly name: string }[];
  };
}

/** Decodes one answer as the client SDK does; anything else is not an answer a guest gets. */
export function decodeAnswer(value: unknown): PrivateGameAnswer {
  return decodePrivateGameAnswer(value, "answer");
}

type Entry = { id: string; name: string; lit?: boolean; container?: { id: string; name: string } };

function thing(entry: Entry, known: ReadonlySet<string> | undefined): SeenThing {
  return {
    id: entry.id,
    name: entry.name,
    ...(entry.lit === undefined ? {} : { lit: entry.lit }),
    ...(known === undefined || known.has(entry.id) ? {} : { new: true as const }),
    ...(entry.container === undefined
      ? {}
      : { holder: { id: entry.container.id, name: entry.container.name } }),
  };
}

interface Now {
  place: string;
  light: Light;
  things: Entry[];
  carried: Entry[];
  people: PrivateGameAnswer["people"];
}

function now(answer: PrivateGameAnswer): Now | undefined {
  const { look } = answer;
  if (!look.ok) return undefined;
  const self = new Set([answer.guestId, ...(look.selfId === undefined ? [] : [look.selfId])]);
  return {
    place: look.name,
    light: answer.light,
    things: [...look.entities],
    carried: [...answer.inventory],
    people: answer.people.filter((person) => !self.has(person.id)),
  };
}

/**
 * Builds the record from this visitor's answer now and, when there is one, their answer before.
 * Undefined when the answer shows no place (the look failed): there is nothing to draw.
 */
export function buildView(answer: PrivateGameAnswer, before?: PrivateGameAnswer): View | undefined {
  const current = now(answer);
  if (current === undefined || current.place.trim() === "") return undefined;
  if (before !== undefined && before.guestId !== answer.guestId)
    throw new Error("The answer before belongs to another visitor");
  const last = before === undefined ? undefined : now(before);
  const lastThings = last && new Set(last.things.map(({ id }) => id));
  const lastCarried = last && new Set(last.carried.map(({ id }) => id));
  const lastPeople = last && new Set(last.people.map(({ id }) => id));
  const look = answer.look as Extract<PrivateGameAnswer["look"], { ok: true }>;
  const view: View = {
    place: current.place,
    light: current.light,
    ways: look.exits.map((exit) => ({
      exit: exit.name,
      ...(exit.destination === undefined ? {} : { to: exit.destination }),
    })),
    things: current.things.map((entry) => thing(entry, lastThings)),
    carried: current.carried.map((entry) => thing(entry, lastCarried)),
    people: current.people.map((person) => ({
      id: person.id,
      name: person.name,
      kind: person.kind,
      ...(lastPeople === undefined || lastPeople.has(person.id) ? {} : { new: true as const }),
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
  return {
    ...view,
    since: {
      ...(last.place === current.place ? {} : { from: last.place }),
      ...(last.light === current.light ? {} : { light: last.light }),
      relit,
      gone: [...gone].map(([id, name]) => ({ id, name })),
      left: last.people.filter(({ id }) => !present.has(id)).map(({ id, name }) => ({ id, name })),
    },
  };
}
