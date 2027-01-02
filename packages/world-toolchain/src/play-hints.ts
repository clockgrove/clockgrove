import { sensesOf, visitorsOf } from "../../application/src/index.js";
import { MAX_HINT_ATTEMPTS } from "../../domain/src/index.js";
import { canonicalSerialize, hintPosition } from "../../kernel/src/index.js";
import type { Step } from "./play-actions.js";
import { type Position, person } from "./play-world.js";

/** Replay the author's acts, never a selected skill result or a lucky branch. */
export function ordinaryRoute(steps: Step[]) {
  return steps
    .filter((step) => step.kind !== "setup")
    .map((step) => {
      const ordinary = { ...step };
      delete ordinary.outcomes;
      if ("result" in ordinary) delete ordinary.result;
      return ordinary;
    });
}

export function hintExport(game: string) {
  const route: { at: string; elapsedMs: string; command: string }[] = [];
  let overflow = false;
  return {
    record(position: Position, player: number, type: string, payload: object) {
      const { state } = position.document;
      const open = state.games?.open.find((g) => g.game === game);
      const who = person(player, position);
      const key = open && hintPosition(state, open, who, sensesOf(visitorsOf(state), who));
      if (!key) return;
      if (route.length === MAX_HINT_ATTEMPTS) {
        overflow = true;
        return;
      }
      route.push({ ...key, command: canonicalSerialize([type, payload]) });
    },
    finish() {
      if (!route.length || overflow) return;
      return { route };
    },
  };
}
