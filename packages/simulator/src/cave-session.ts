import { decodeOpaqueId, type SubjectId } from "@clockgrove/contracts";
import { canonicalBytes } from "@clockgrove/kernel";
import { bytesEqual } from "./canonical-decode.js";
import type { bindCave, CaveEvent, CaveRenewal, CaveState } from "./cave.js";
import { normalize } from "./cave-commands.js";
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
    const personal =
      mode === "shared" && cave.renewal === "per-visitor"
        ? new Map<string, { state: CaveState; renewal: CaveRenewal }>()
        : undefined;

    function visitor(id: string) {
      const actor = decodeOpaqueId(
        guestId ?? id,
        guestId === null ? "SubjectId" : "WorldPersonaId",
      );
      function act(command: string) {
        const progress = personal?.get(actor);
        const current = progress?.state ?? state;
        const turn = records.length + 1;
        const renewal: CaveRenewal | undefined = personal
          ? (progress?.renewal ?? {
              kind: "renewal",
              actor,
              rule: "per-visitor",
              cause: "first-accepted-command",
              turn,
            })
          : undefined;
        const result =
          renewal && normalize(command) === "why?"
            ? ({
                ok: true,
                state: current,
                events: [],
                message: `${renewal.actor}'s first accepted command on turn ${renewal.turn} renewed the treasures and puzzles under the ${renewal.rule} rule.`,
              } as const)
            : cave.turn(current, command, actor);
        if (!result.ok) return result;
        const record: CaveRecord = {
          mode,
          gameId,
          actor,
          turn,
          command,
          message: result.message,
          events: renewal && !progress ? [renewal, ...result.events] : result.events,
        };
        if (personal && renewal) personal.set(actor, { state: result.state, renewal });
        else state = result.state;
        records.push(record);
        return { ok: true, record: structuredClone(record) } as const;
      }
      function view() {
        const own = cave.view(personal?.get(actor)?.state ?? state, actor);
        if (!personal) return own;
        const burningLanterns: string[] = [];
        for (const [holder, progress] of personal)
          if (progress.state.lit) burningLanterns.push(holder);
        return { ...own, burningLanterns, actions: [...own.actions, "why?"] };
      }
      return { act, view };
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
