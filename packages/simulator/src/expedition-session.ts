import { decodeOpaqueId } from "@clockgrove/contracts";
import { canonicalBytes } from "@clockgrove/kernel";
import { bytesEqual } from "./canonical-decode.js";
import type { ElementChange } from "./elements.js";
import {
  type bindExpedition,
  type ExpeditionAction,
  type ExpeditionEvent,
  type ExpeditionState,
} from "./expedition.js";
import type { GameIssuer } from "./private-game.js";

type Risk = ExpeditionAction | "save" | "restore";
export type ExpeditionCommand = Risk | "undo" | "confirm" | "cancel";

export interface ExpeditionView {
  readonly goal: string;
  readonly state: ExpeditionState;
  readonly commands: readonly ExpeditionCommand[];
  readonly prompt: { readonly command: Risk; readonly warning: string } | null;
}

/** Journal positions are one-based record numbers, with zero for the initial position. */
export interface ExpeditionRecord extends Guest {
  readonly command: ExpeditionCommand;
  readonly events: readonly ExpeditionEvent[];
  /** What caught, went out, burned away, poured or spilled on this turn. */
  readonly matter?: readonly ElementChange[];
  readonly prompt: ExpeditionView["prompt"];
  readonly state: ExpeditionState;
  readonly position: number;
  readonly saved: number | null;
}

interface Position {
  readonly number: number;
  readonly state: ExpeditionState;
  readonly previous?: Position;
}

type Guest = ReturnType<GameIssuer["issue"]>;
export function expeditionGames(
  bound: ReturnType<typeof bindExpedition>,
  issuer: GameIssuer,
  { typed = false }: { readonly typed?: boolean } = {},
) {
  const { initial, turn: step, goal, dropName } = bound;
  // Text commands take by name, so two things of one name have no text form; typed keys take by id.
  if (!typed && bound.takeLamp === bound.takeTreasure)
    throw new Error("Expedition items must have distinct names");
  const actions = (state: ExpeditionState) => bound.actions(state, typed);
  /** Start one private game. Unavailable commands return undefined and leave no record. */
  function session({ gameId, guestId }: Guest) {
    decodeOpaqueId(gameId, "GameId");
    decodeOpaqueId(guestId, "WorldPersonaId");
    const history: ExpeditionRecord[] = [];
    let current: Position = { number: 0, state: initial() };
    let saved: Position | undefined;
    let prompt: ExpeditionView["prompt"] = null;

    function commands(): ExpeditionCommand[] {
      if (prompt) return ["confirm", "cancel"];
      const choices: ExpeditionCommand[] = [...actions(current.state), "save"];
      if (current.previous) choices.push("undo");
      if (saved) choices.push("restore");
      return choices;
    }

    function act(command: ExpeditionCommand): ExpeditionRecord | undefined {
      // A pour or a hold names its things, so it is taken when possible rather than listed.
      const tends = !prompt && bound.tending(current.state, command) !== undefined;
      if (!tends && !commands().includes(command)) return undefined;
      const action = prompt && command === "confirm" ? prompt.command : command;
      prompt = null;
      let events: readonly ExpeditionEvent[] = [];
      let matter: readonly ElementChange[] | undefined;
      switch (action) {
        case "cancel":
        case "confirm":
          break;
        case "undo":
          if (current.previous) current = current.previous;
          break;
        case "save":
          if (saved && saved !== current && command !== "confirm") {
            prompt = {
              command: action,
              warning: "Replace your only save? The old save will be lost.",
            };
          } else saved = current;
          break;
        case "restore":
          if (saved && saved !== current && command !== "confirm") {
            prompt = {
              command: action,
              warning: "Restore your save? Unsaved progress will be lost.",
            };
          } else if (saved) current = saved;
          break;
        default: {
          const turn = step(current.state, action, guestId);
          if (!turn) return undefined;
          const fatal = turn.events.some((event) => event.kind === "death");
          if (fatal && command !== "confirm") {
            prompt = {
              command: action,
              warning: `You will die, drop everything on the ${dropName} and lose your save and undo history. Continue?`,
            };
            break;
          }
          ({ events, matter } = turn);
          const position = { number: history.length + 1, state: turn.state };
          if (fatal) {
            saved = undefined;
            current = position;
          } else current = { ...position, previous: current };
        }
      }
      const record = {
        gameId,
        guestId,
        command,
        events,
        ...(matter && { matter }),
        prompt,
        state: current.state,
        position: current.number,
        saved: saved?.number ?? null,
      };
      history.push(record);
      return structuredClone(record);
    }

    return {
      act,
      view(): ExpeditionView {
        return structuredClone({
          goal,
          state: current.state,
          commands: commands(),
          prompt,
        });
      },
      journal(): readonly ExpeditionRecord[] {
        return structuredClone(history);
      },
    };
  }

  /** Rebuild playable history, checking each command and its consequences against the host journal. */
  function resume(history: readonly ExpeditionRecord[]) {
    const game = session(history[0] ?? issuer.issue());
    for (const record of history) {
      const actual = game.act(record.command);
      if (!actual || !bytesEqual(canonicalBytes(actual), canonicalBytes(record))) {
        throw new Error("Inconsistent expedition journal");
      }
    }
    return game;
  }

  return {
    initial: bound.plain,
    actions,
    turn: step,
    start: () => session(issuer.issue()),
    resume,
  };
}
