import type { LeavingAct } from "@clockgrove/kernel";
import type { GameEvent } from "./private-game.js";

/** An act that left a thing where another can find it, or brought it into the game. */
export interface Leaving {
  readonly act: LeavingAct;
  /** The guest id of who did it. */
  readonly by: string;
  /** The active turn it was done in, and its position in the game's journal. */
  readonly turn: number;
  readonly position: number;
}

/** A turn as the journal's acts are read by it: the act that made it, and a lift's thing. */
interface LeftTurn {
  readonly action: number;
  readonly borne?: { readonly objectId: string; readonly by: string; readonly taken: boolean };
}

/**
 * Who brought the thing `objectId` into the game and who last left it, oldest first, by the active
 * `turns`: an act undone since left nothing. A visitor who went away with it in hand left it.
 */
export function leavingsOf(
  journal: readonly GameEvent[],
  turns: readonly LeftTurn[],
  objectId: string,
  guestAt: (personId: string) => string | undefined,
): readonly Leaving[] {
  const turnOf = new Map(turns.map((turn, index) => [turn.action, index]));
  const first = journal[0];
  const starter = first?.kind === "started" ? first.guestId : "";
  let brought: Leaving | undefined;
  let left: Leaving | undefined;
  let holder: string | undefined;
  let turn = 0;
  journal.forEach((entry, index) => {
    const position = index + 1;
    const leave = (act: LeavingAct, by: string) => {
      left = { act, by, turn, position };
      holder = undefined;
    };
    if (entry.kind === "left" && entry.guestId === holder) return leave("drop", entry.guestId);
    const made = turnOf.get(position);
    if (entry.kind !== "action" || made === undefined) return;
    turn = made;
    const by = entry.by ?? starter;
    const { event } = entry;
    const { borne } = turns[made]!;
    if (borne?.objectId === objectId) {
      if (borne.taken) holder = by;
      else leave("drop", borne.by);
      return;
    }
    if (!("objectId" in event) || event.objectId !== objectId) return;
    switch (event.kind) {
      case "brought":
        brought = { act: "brought", by, turn, position };
        holder = by;
        break;
      case "pickup":
        holder = by;
        break;
      case "received":
        leave("give", guestAt(event.from) ?? by);
        holder = by;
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
  });
  return [brought, left].filter((leaving) => leaving !== undefined);
}
