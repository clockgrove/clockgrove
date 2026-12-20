import { decodeOpaqueId, type SubjectId } from "@clockgrove/contracts";
import { canonicalBytes } from "@clockgrove/kernel";
import { bytesEqual } from "./canonical-decode.js";
import type { bindCave, CaveEvent } from "./cave.js";
import type { GameIssuer } from "./private-game.js";

type Guest = ReturnType<GameIssuer["issue"]>;

/** One accepted command and all character decisions it triggered. */
export interface CaveRecord {
  readonly mode: "private" | "shared";
  readonly gameId: string;
  readonly actor: string;
  readonly turn: number;
  readonly command: string;
  readonly message: string;
  readonly events: readonly CaveEvent[];
}

/** Only the trusted host may open a board or bind an authenticated subject. */
export function caveGames(cave: ReturnType<typeof bindCave>, issuer: GameIssuer) {
  function board(gameId: string, guestId: string | null, history: readonly CaveRecord[]) {
    decodeOpaqueId(gameId, "GameId");
    const mode = guestId === null ? "shared" : "private";
    const records: CaveRecord[] = [];
    let state = cave.initial();

    function visitor(id: string) {
      const actor = decodeOpaqueId(
        guestId ?? id,
        guestId === null ? "SubjectId" : "WorldPersonaId",
      );
      function act(command: string) {
        const result = cave.turn(state, command, actor);
        if (!result.ok) return result;
        const record: CaveRecord = {
          mode,
          gameId,
          actor,
          turn: records.length + 1,
          command,
          message: result.message,
          events: result.events,
        };
        state = result.state;
        records.push(record);
        return { ok: true, record: structuredClone(record) } as const;
      }
      return { act, view: () => cave.view(state, actor) };
    }

    for (const record of history) {
      const actual = visitor(record.actor).act(record.command);
      if (!actual.ok || !bytesEqual(canonicalBytes(actual.record), canonicalBytes(record))) {
        throw new Error("Inconsistent cave journal");
      }
    }
    return { visitor, journal: (): readonly CaveRecord[] => structuredClone(records) };
  }

  function resume({ gameId, guestId }: Guest, history: readonly CaveRecord[]) {
    decodeOpaqueId(guestId, "WorldPersonaId");
    const game = board(gameId, guestId, history);
    return { gameId, guestId, ...game.visitor(guestId), journal: game.journal };
  }

  function shared(gameId: string, history: readonly CaveRecord[] = []) {
    const game = board(gameId, null, history);
    return { visitor: (subject: SubjectId) => game.visitor(subject), journal: game.journal };
  }

  return { start: () => resume(issuer.issue(), []), resume, shared };
}
