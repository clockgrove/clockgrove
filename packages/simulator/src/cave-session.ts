import { canonicalBytes } from "@clockgrove/kernel";
import { bytesEqual } from "./canonical-decode.js";
import {
  type CaveAction,
  type CaveEvent,
  type CaveState,
  caveActions,
  caveTurn,
  initialCaveState,
} from "./cave.js";

type Risk = CaveAction | "save" | "restore";
export type CaveCommand = Risk | "undo" | "confirm" | "cancel";

export interface CaveView {
  readonly goal: "Bring the humming stone home to the hut.";
  readonly state: CaveState;
  readonly commands: readonly CaveCommand[];
  readonly prompt: { readonly command: Risk; readonly warning: string } | null;
}

/** Journal positions are one-based record numbers, with zero for the initial hut. */
export interface CaveRecord {
  readonly command: CaveCommand;
  readonly events: readonly CaveEvent[];
  readonly prompt: CaveView["prompt"];
  readonly state: CaveState;
  readonly position: number;
  readonly saved: number | null;
}

interface Position {
  readonly number: number;
  readonly state: CaveState;
  readonly previous?: Position;
}

/** Start one private game. Unavailable commands return undefined and leave no record. */
export function createCaveSession() {
  const history: CaveRecord[] = [];
  let current: Position = { number: 0, state: initialCaveState() };
  let saved: Position | undefined;
  let prompt: CaveView["prompt"] = null;

  function commands(): CaveCommand[] {
    if (prompt) return ["confirm", "cancel"];
    const choices: CaveCommand[] = [...caveActions(current.state), "save"];
    if (current.previous) choices.push("undo");
    if (saved) choices.push("restore");
    return choices;
  }

  function act(command: CaveCommand): CaveRecord | undefined {
    if (!commands().includes(command)) return undefined;
    const action = prompt && command === "confirm" ? prompt.command : command;
    prompt = null;
    let events: readonly CaveEvent[] = [];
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
        const turn = caveTurn(current.state, action);
        if (!turn) return undefined;
        const fatal = turn.events.some((event) => event.kind === "death");
        if (fatal && command !== "confirm") {
          prompt = {
            command: action,
            warning:
              "You will die, drop everything on the ledge and lose your save and undo history. Continue?",
          };
          break;
        }
        events = turn.events;
        const position = { number: history.length + 1, state: turn.state };
        if (fatal) {
          saved = undefined;
          current = position;
        } else current = { ...position, previous: current };
      }
    }
    const record = {
      command,
      events,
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
    view(): CaveView {
      return structuredClone({
        goal: "Bring the humming stone home to the hut." as const,
        state: current.state,
        commands: commands(),
        prompt,
      });
    },
    journal(): readonly CaveRecord[] {
      return structuredClone(history);
    },
  };
}

/** Rebuild playable history, checking each command and its consequences against the host journal. */
export function replayCaveSession(history: readonly CaveRecord[]) {
  const session = createCaveSession();
  for (const record of history) {
    const actual = session.act(record.command);
    if (!actual || !bytesEqual(canonicalBytes(actual), canonicalBytes(record))) {
      throw new Error("Inconsistent cave journal");
    }
  }
  return session;
}
