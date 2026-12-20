import { decodeOpaqueId, type SubjectId } from "@clockgrove/contracts";
import {
  canonicalBytes,
  type LiveDecisionPoint,
  type LiveDecisionRecord,
  replayLiveDecision,
  resolveLiveDecision,
} from "@clockgrove/kernel";
import { bytesEqual } from "./canonical-decode.js";
import type { bindCave, CaveEvent, CaveRenewal, CaveState, CaveTurn } from "./cave.js";
import { normalize } from "./cave-commands.js";
import type { GameIssuer } from "./private-game.js";

type Guest = ReturnType<GameIssuer["issue"]>;

export type CaveChooser = (point: LiveDecisionPoint) => Promise<string | null>;

/** One accepted command and all character decisions it triggered. */
export interface CaveRecord {
  readonly mode: "private" | "shared";
  readonly gameId: string;
  readonly actor: string;
  readonly turn: number;
  readonly command: string;
  readonly message: string;
  readonly events: readonly CaveEvent[];
  readonly decisions?: readonly LiveDecisionRecord[];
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

    function visitor(id: string, replay?: readonly LiveDecisionRecord[]) {
      const actor = decodeOpaqueId(
        guestId ?? id,
        guestId === null ? "SubjectId" : "WorldPersonaId",
      );
      function renewalForTurn(): CaveRenewal | undefined {
        if (!personal) return undefined;
        return (
          personal.get(actor)?.renewal ?? {
            kind: "renewal",
            actor,
            rule: "per-visitor",
            cause: "first-accepted-command",
            turn: records.length + 1,
          }
        );
      }
      function* stepsFor(command: string): Generator<LiveDecisionPoint, CaveTurn, string> {
        const current = personal?.get(actor)?.state ?? state;
        if (personal && normalize(command) === "why?") {
          const renewal = renewalForTurn()!;
          return {
            ok: true,
            state: current,
            events: [],
            message: `${renewal.actor}'s first accepted command on turn ${renewal.turn} renewed the treasures and puzzles under the ${renewal.rule} rule.`,
          };
        }
        return yield* cave.steps(current, command, actor);
      }
      function commit(command: string, result: CaveTurn, decisions: LiveDecisionRecord[]) {
        if (!result.ok) return result;
        const turn = records.length + 1;
        const renewal = renewalForTurn();
        const record: CaveRecord = {
          mode,
          gameId,
          actor,
          turn,
          command,
          message: result.message,
          events: renewal && renewal.turn === turn ? [renewal, ...result.events] : result.events,
          ...(decisions.length && { decisions }),
        };
        if (personal && renewal) personal.set(actor, { state: result.state, renewal });
        else state = result.state;
        records.push(record);
        return { ok: true, record: structuredClone(record) } as const;
      }
      function act(command: string) {
        const steps = stepsFor(command);
        const decisions: LiveDecisionRecord[] = [];
        let step = steps.next();
        while (!step.done) {
          const saved = replay?.[decisions.length];
          const record = saved
            ? replayLiveDecision(step.value, saved)
            : resolveLiveDecision(step.value, undefined);
          decisions.push(record);
          step = steps.next(record.choice);
        }
        return commit(command, step.value, decisions);
      }
      async function actLive(command: string, choose: CaveChooser) {
        const before = records.length;
        const steps = stepsFor(command);
        const decisions: LiveDecisionRecord[] = [];
        let step = steps.next();
        while (!step.done) {
          let answer: string | null;
          try {
            answer = await choose(structuredClone(step.value));
          } catch {
            answer = null;
          }
          if (records.length !== before)
            return { ok: false, reason: "The board changed." } as const;
          const record = resolveLiveDecision(step.value, answer ?? null);
          decisions.push(record);
          step = steps.next(record.choice);
        }
        return commit(command, step.value, decisions);
      }
      function view() {
        const own = cave.view(personal?.get(actor)?.state ?? state, actor);
        if (!personal) return own;
        const burningLanterns: string[] = [];
        for (const [holder, progress] of personal)
          if (progress.state.lit) burningLanterns.push(holder);
        return { ...own, burningLanterns, actions: [...own.actions, "why?"] };
      }
      return { act, actLive, view };
    }

    for (const record of history) {
      const actual = visitor(record.actor, record.decisions).act(record.command);
      if (!actual.ok || !bytesEqual(canonicalBytes(actual.record), canonicalBytes(record))) {
        throw new Error("Inconsistent cave journal");
      }
    }
    return {
      visitor: (id: string) => visitor(id),
      journal: (): readonly CaveRecord[] => structuredClone(records),
    };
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
