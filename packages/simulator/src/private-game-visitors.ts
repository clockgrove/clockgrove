import { type LeavingAct, nameReading, type VisitorSenseFact } from "@clockgrove/kernel";
import type { GameFact } from "@clockgrove/world-pack-sdk";
import type { GameEvent, PrivateGameDefinition, PrivateGamePerson } from "./private-game.js";
import { visitorName } from "./private-game-characters.js";
import { GAVE_BACK, type WitnessedDeed } from "./private-game-feed.js";
import { type Helping, inHelp } from "./private-game-together.js";

/** A visitor as the others perceive them: a handle for this game and their name or ordinal. */
export function personOf({ name, ordinal }: { readonly name?: string; readonly ordinal: number }) {
  return {
    id: `visitor-person-${ordinal}`,
    name: name ?? `Visitor ${ordinal}`,
    kind: "visitor",
  } satisfies PrivateGamePerson;
}

/** `guestId`'s place in the journal's join order, from 1, counting visitors who left. */
export function ordinalOf(journal: readonly GameEvent[], guestId: string) {
  return (
    journal
      .filter((entry) => entry.kind === "started" || entry.kind === "joined")
      .findIndex((entry) => entry.guestId === guestId) + 1
  );
}

/**
 * Each visitor's name as a character's memories hold it, in join order from 1, those who
 * left too (`visitorName`). A name an earlier visitor already had is followed by the
 * visitor's join number, so each line, and each alias the prompt gives it, is one visitor's.
 */
export function rememberedNames(journal: readonly GameEvent[]): readonly string[] {
  const names: string[] = [];
  for (const entry of journal) {
    if (entry.kind !== "started" && entry.kind !== "joined") continue;
    const ordinal = names.length + 1;
    const name = visitorName(personOf({ ...entry, ordinal }).name);
    names.push(names.includes(name) ? `${name} (${ordinal})` : name);
  }
  return names;
}

/** Whose an entry is: the starter's, unless it names another visitor or follows one's request. */
function ownerOf(entry: GameEvent, owners: readonly string[], starter: string) {
  switch (entry.kind) {
    case "joined":
      return entry.guestId;
    case "action":
    case "warned":
    case "hint-request":
    case "point":
      return entry.by ?? starter;
    case "hint":
      return owners[entry.cause - 1] ?? starter;
    case "hearing":
      return entry.hearing.personaId as string;
    case "won":
    case "recalled":
    case "withdrawn":
      return entry.for;
    case "left":
      return entry.guestId;
    case "perception":
      return entry.for ?? starter;
    default:
      return starter;
  }
}

/** An entry's causes, in its owner's own positions; a cause that is not theirs is the entry itself. */
function remap(
  entry: GameEvent,
  own: number,
  at: (shared: number) => number | undefined,
): GameEvent {
  switch (entry.kind) {
    case "hearing": {
      const cause = at(entry.cause) ?? own;
      return {
        ...entry,
        cause,
        hearing: {
          ...entry.hearing,
          commandId: String(cause) as typeof entry.hearing.commandId,
        },
      };
    }
    case "point":
    case "hint":
    case "won":
    case "recalled":
    case "perception":
      return { ...entry, cause: at(entry.cause) ?? own };
    case "undo":
      return entry.action === null ? entry : { ...entry, action: at(entry.action) ?? entry.action };
    default:
      return entry;
  }
}

/**
 * One visitor's journal: the entries that are theirs, numbered from 1 in their own order, each
 * cause given in those positions. Before anyone joins it is the whole journal.
 */
export function ownJournal(journal: readonly GameEvent[], guestId: string) {
  const first = journal[0];
  const starter = first?.kind === "started" ? first.guestId : guestId;
  const owners: string[] = [];
  const positions = new Map<number, number>();
  const mine: { shared: number; entry: GameEvent }[] = [];
  journal.forEach((entry, index) => {
    const owner = ownerOf(entry, owners, starter);
    owners.push(owner);
    if (owner !== guestId) return;
    positions.set(index + 1, mine.length + 1);
    mine.push({ shared: index + 1, entry });
  });
  const at = (shared: number) => positions.get(shared);
  return {
    starter,
    at,
    entries: mine.map(({ shared, entry }, index) => ({
      shared,
      position: index + 1,
      entry: remap(entry, index + 1, at),
    })),
  };
}

type Item = PrivateGameDefinition["policy"]["entities"][number];

/** The pack ids of the things an action's event and facts touch. */
export function touched(
  event: {
    readonly kind: string;
    readonly objectId?: string;
    readonly containerId?: string;
    readonly targetId?: string;
  },
  facts: readonly VisitorSenseFact[] = [],
) {
  const ids = new Set<string>();
  for (const id of [event.objectId, event.containerId, event.targetId])
    if (id !== undefined) ids.add(id);
  for (const fact of facts) if (fact.kind === "light-changed") ids.add(fact.objectId);
  return ids;
}

/** What another visitor's action did to `item`, in a few words. */
export function didTo(
  item: Item | undefined,
  event: GameFact | { kind: string },
  facts: readonly VisitorSenseFact[] = [],
) {
  if (!item) return "changed something here";
  const { proper, article } = nameReading(item);
  const thing = proper ? item.name : `${article ?? "the"} ${item.name}`;
  const lit = facts.find((fact) => fact.kind === "light-changed" && fact.objectId === item.id);
  if (lit?.kind === "light-changed") return `${lit.burning ? "lit" : "put out"} ${thing}`;
  switch (event.kind) {
    case "pickup":
      return `took ${thing}`;
    case "drop":
      return `dropped ${thing}`;
    case "put":
      return `moved ${thing}`;
    case "use":
      return `used ${thing}`;
    case "brought":
      return `brought ${thing}`;
    case "recalled":
      return `called back ${thing}`;
    case "gave":
      return `gave away ${thing}`;
    case "received":
      return `took ${thing}`;
    default:
      return "changed something here";
  }
}

/** An act that left a thing where another can find it, or brought it into the game. */
export interface Leaving {
  readonly act: LeavingAct;
  /** The guest id of who did it. */
  readonly by: string;
  /** The active turn it was done in, and its position in the game's journal. */
  readonly turn: number;
  readonly position: number;
}

/** A turn as it stands once whoever left during it is gone: who has what, and helps whom. */
interface LeftTurn {
  readonly action: number;
  readonly possessions: readonly {
    readonly objectId: string;
    readonly holder: { readonly kind: string; readonly personaId?: string };
  }[];
  readonly helping?: Helping;
  readonly borne?: { readonly objectId: string; readonly by: string; readonly taken: boolean };
  /** What its act did as it was done, whoever has left since. */
  readonly witnessed?: { readonly deed: WitnessedDeed };
}

/** Whether the turn's letting go put `objectId` back in the hands of whom it was held for. */
const gaveBack = ({ witnessed }: LeftTurn, objectId: string) =>
  witnessed?.deed.kind === "together" &&
  witnessed.deed.told?.some((told) => told.objectId === objectId && told.text === GAVE_BACK);

/**
 * The visitors who have `objectId` between them: its holder, who bears it too, and whoever another
 * visitor or a character holds it for.
 */
function bearers({ possessions, helping }: LeftTurn, objectId: string): string[] {
  const has = possessions.find((held) => held.objectId === objectId)?.holder.personaId;
  const of = (item: { readonly objectId: string }) => item.objectId === objectId;
  return [
    ...(has === undefined ? [] : [has]),
    ...(helping?.lifts.filter(of) ?? []).flatMap(({ partner }) =>
      "guestId" in partner ? [partner.guestId] : [],
    ),
    ...(helping?.holds.filter(of) ?? []).map((hold) => hold.for),
  ];
}

/**
 * Who brought the thing `objectId` into the game and who last left it, oldest first, by the active
 * `turns`: an act undone since left nothing. A visitor who went away with it in hand, or while
 * bearing or holding it with another, left it, as did one who let go of it.
 */
export function leavingsOf(
  journal: readonly GameEvent[],
  turns: readonly LeftTurn[],
  objectId: string,
  guestAt: (personId: string) => string | undefined,
): readonly Leaving[] {
  const first = journal[0];
  const starter = first?.kind === "started" ? first.guestId : "";
  let brought: Leaving | undefined;
  let left: Leaving | undefined;
  let having: string[] = [];
  turns.forEach((state, turn) => {
    const { action } = state;
    const entry = journal[action - 1];
    const leave = (act: LeavingAct, by: string, position = action) => {
      left = { act, by, turn, position };
      having = [];
    };
    if (entry?.kind === "action") {
      const { event } = entry;
      const by = entry.by ?? starter;
      const lies = !state.possessions.some((held) => held.objectId === objectId);
      const before = turns[turn - 1]?.helping;
      if (event.kind === "let-go" && lies && before && inHelp(before, objectId)) {
        const hold = before.holds.find((held) => held.objectId === objectId);
        // Given back, it was in its owner's hands when they left; else letting go set it down.
        if (hold && gaveBack(state, objectId)) having = [hold.for];
        else if (having.includes(by)) leave("drop", by);
      } else if (event.kind === "asked" && state.borne?.taken && state.borne.objectId === objectId)
        // A character asked to lift it with them does so at once.
        having = [state.borne.by];
      else if (event.kind === "answered" && entry.action.kind === "accept") {
        // A yes to a lift or a hold puts the thing between the two.
        const asker = guestAt(entry.action.personId);
        const ask = before?.asks.find((one) => one.by === asker && one.to === by);
        if (asker !== undefined && ask?.objectId === objectId) having = [asker, by];
      } else if ("objectId" in event && event.objectId === objectId)
        switch (event.kind) {
          case "brought":
            brought = { act: "brought", by, turn, position: action };
            having = [by];
            break;
          case "pickup":
            having = [by];
            break;
          case "received":
            leave("give", guestAt(event.from) ?? by);
            having = [by];
            break;
          case "gave":
            leave("give", by);
            break;
          case "drop":
            leave("drop", by);
            break;
          case "put":
            leave("placeInContainer", by);
            break;
          case "recalled":
            leave("recalled", by);
            break;
        }
    }
    const now = bearers(state, objectId);
    if (now.length === 0 && having.length > 0) {
      // It lies here though nobody put it down: the first of them to leave the game set it down.
      const next = turns[turn + 1]?.action ?? journal.length + 1;
      for (let position = action + 1; position < next; position += 1) {
        const gone = journal[position - 1];
        if (gone?.kind !== "left" || !having.includes(gone.guestId)) continue;
        leave("drop", gone.guestId, position);
        break;
      }
    }
    having = now;
  });
  return [brought, left].filter((leaving) => leaving !== undefined);
}
