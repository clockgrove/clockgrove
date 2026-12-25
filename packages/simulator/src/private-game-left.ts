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

/** A thing that left the hands it was in, whose act or going did it, and the journal's entry of that. */
export interface SetDown {
  readonly objectId: string;
  readonly by: string;
  readonly position: number;
}

/** A turn as the journal's acts are read by it: the act that made it, and what it set down. */
interface LeftTurn {
  readonly action: number;
  readonly setDown?: readonly SetDown[];
}

type Held = readonly { readonly objectId: string }[];

/** What was held `before` and is in nobody's hands `after`, set down `by` a guest. */
export function noLongerHeld(before: Held, after: Held, by: string, position: number): SetDown[] {
  const held = new Set(after.map(({ objectId }) => objectId));
  return before.flatMap(({ objectId }) => (held.has(objectId) ? [] : [{ objectId, by, position }]));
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
  turns.forEach(({ action, setDown = [] }, turn) => {
    const entry = journal[action - 1];
    if (entry?.kind === "action") {
      const { event } = entry;
      const by = entry.by ?? starter;
      const leave = (act: LeavingAct, who = by) => {
        left = { act, by: who, turn, position: action };
      };
      if ("objectId" in event && event.objectId === objectId)
        switch (event.kind) {
          case "brought":
            brought = { act: "brought", by, turn, position: action };
            break;
          case "received":
            leave("give", guestAt(event.from));
            break;
          case "gave":
            leave("give");
            break;
          case "drop":
            leave("drop");
            break;
          case "put":
            leave("placeInContainer");
            break;
          case "recalled":
            leave("recalled");
            break;
        }
    }
    for (const { by, position } of setDown.filter((thing) => thing.objectId === objectId))
      left = { act: "drop", by, turn, position };
  });
  return [brought, left].filter((leaving) => leaving !== undefined);
}
