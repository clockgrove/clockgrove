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
import type { ElementChange } from "./elements.js";
import type { GameIssuer } from "./private-game.js";

type Guest = ReturnType<GameIssuer["issue"]>;

export type CaveChooser = (point: LiveDecisionPoint) => Promise<string | null>;

/** One accepted command or decision-bearing refusal. Turn indexes the journal. */
export interface CaveRecord {
  readonly mode: "private" | "shared";
  readonly gameId: string;
  readonly actor: string;
  readonly turn: number;
  readonly command: string;
  readonly message: string;
  readonly events: readonly CaveEvent[];
  readonly decisions?: readonly LiveDecisionRecord[];
  /** What caught, went out, burned away, poured or spilled on this turn. */
  readonly matter?: readonly ElementChange[];
}

/** Each recorded choice and visible routine behind one turn's events, in order. */
export function explain(record: Pick<CaveRecord, "events" | "decisions">) {
  const reasons: string[] = [];
  const sources = {
    picked: "Model choice",
    invalid: "Invalid choice, using the fallback",
    unavailable: "Model unavailable, using the fallback",
    off: "Models off, using the fallback",
  };
  function decision(point: string) {
    const d = record.decisions?.find((d) => d.pointId === point);
    if (!d) return;
    const option = d.options.find((o) => o.key === d.choice)!;
    reasons.push(`${d.actorId} (${sources[d.status]}): ${option.description}`);
  }
  decision("visitor.meaning");
  for (const event of record.events) {
    switch (event.kind) {
      case "speech":
        decision("hermit.trust");
        decision("hermit.secret");
        break;
      case "corner":
        decision("tinker.corner");
        break;
      case "inspect":
        reasons.push(
          `${event.actorId} looked in ${event.place} first because visitors left things there three times.`,
        );
        break;
      case "renewal":
        reasons.push(
          `${event.actor}'s first accepted command on turn ${event.turn} renewed the treasures and puzzles under the ${event.rule} rule.`,
        );
        break;
      case "walk":
        reasons.push(`${event.actorId} walked to ${event.place}, the next stop on his patrol.`);
        decision("tinker.collect");
        break;
    }
  }
  return reasons;
}

/** Where one turn happened for its player, and the pack's readings of the characters. */
export interface PlayerScope {
  readonly actor: string;
  /** The player's room after the turn. */
  readonly here: string;
  /** The collector's room before the turn, in the player's own state. */
  readonly collectorWas: string;
  /** Capitalized readings, such as "The tinker". */
  readonly collector: string;
  readonly hermit: string;
  readonly thing: (id: string) => string;
}

/**
 * The player's own reasons for one turn: only the choices and routines that acted in their
 * room, in the pack's words. The collector's walk elsewhere and other rooms stay hidden.
 */
export function tell(record: Pick<CaveRecord, "events" | "decisions">, scope: PlayerScope) {
  const { here, collector, hermit } = scope;
  const lines: string[] = [];
  const choice = (point: string) => record.decisions?.find((d) => d.pointId === point)?.choice;
  const meaning = choice("visitor.meaning");
  if (meaning)
    lines.push(
      meaning === "clarify"
        ? "More than one thing here answers to that name, so you are asked which one."
        : "More than one thing here answers to that name; the likeliest one was taken.",
    );
  const trust = { trust: "trusts you", doubt: "is not ready to confide in you" };
  const secret = { share: "shares the secret with you", withhold: "keeps the secret for now" };
  for (const event of record.events) {
    switch (event.kind) {
      case "renewal":
        if (event.actor === scope.actor)
          lines.push("Your first turn renewed the treasures and puzzles for you.");
        break;
      case "speech": {
        const trusted = choice("hermit.trust") as keyof typeof trust | undefined;
        const shared = choice("hermit.secret") as keyof typeof secret | undefined;
        if (trusted && trust[trusted]) lines.push(`${hermit} ${trust[trusted]}.`);
        if (shared && secret[shared]) lines.push(`${hermit} ${secret[shared]}.`);
        break;
      }
      case "corner":
        lines.push(event.message);
        break;
      case "inspect":
        if (event.place === here)
          lines.push(`${collector} looks here first, because visitors keep leaving things here.`);
        break;
      case "walk": {
        const was = scope.collectorWas === here;
        const is = event.place === here;
        if (is && !was) lines.push(`${collector} arrives, making the rounds.`);
        if (was && !is) lines.push(`${collector} moves on, making the rounds.`);
        if (is && choice("tinker.collect") === "pass")
          lines.push(`${collector} leaves everything in place.`);
        break;
      }
      case "exchange":
        if (event.place === here)
          lines.push(
            `${collector} takes ${scope.thing(event.itemId)} and leaves ${scope.thing(event.trinketId)}.`,
          );
        break;
    }
  }
  return lines;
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
      function present(): CaveState {
        const progress = personal?.get(actor)?.state;
        return progress ? { ...progress, homeDrops: state.homeDrops ?? 0 } : state;
      }
      function* stepsFor(command: string): Generator<LiveDecisionPoint, CaveTurn, string> {
        const current = present();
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
        if (!result.ok && !decisions.length) return result;
        const turn = records.length + 1;
        const renewal = result.ok ? renewalForTurn() : undefined;
        const events = result.ok ? result.events : [];
        const record: CaveRecord = {
          mode,
          gameId,
          actor,
          turn,
          command,
          message: result.ok ? result.message : result.reason,
          events: renewal && renewal.turn === turn ? [renewal, ...events] : events,
          ...(decisions.length && { decisions }),
          ...(result.ok && result.matter && { matter: result.matter }),
        };
        records.push(record);
        if (!result.ok) return result;
        if (personal && renewal) {
          const { homeDrops, ...progress } = result.state;
          if (homeDrops) state = { ...state, homeDrops };
          personal.set(actor, { state: progress, renewal });
        } else state = result.state;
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
      function why(turn = records.length): readonly string[] {
        const record = records[turn - 1];
        return record ? explain(record) : [];
      }
      function view() {
        const own = cave.view(personal?.get(actor)?.state ?? state, actor);
        if (!personal) return own;
        const burningLanterns: string[] = [];
        for (const [holder, progress] of personal)
          if (progress.state.lit) burningLanterns.push(holder);
        return { ...own, burningLanterns, actions: [...own.actions, "why?"] };
      }
      return { act, actLive, why, view, state: () => structuredClone(present()) };
    }

    for (const record of history) {
      const index = records.length;
      visitor(record.actor, record.decisions).act(record.command);
      const actual = records[index];
      if (!actual || !bytesEqual(canonicalBytes(actual), canonicalBytes(record))) {
        throw new Error("Inconsistent cave journal");
      }
    }
    return {
      visitor: (id: string, replay?: readonly LiveDecisionRecord[]) => visitor(id, replay),
      journalSize: () => records.length,
      journal: (): readonly CaveRecord[] => structuredClone(records),
    };
  }

  function resume({ gameId, guestId }: Guest, history: readonly CaveRecord[]) {
    decodeOpaqueId(guestId, "WorldPersonaId");
    const game = board(gameId, guestId, history);
    return {
      gameId,
      guestId,
      ...game.visitor(guestId),
      journal: game.journal,
      journalSize: game.journalSize,
    };
  }

  function shared(gameId: string, history: readonly CaveRecord[] = []) {
    const game = board(gameId, null, history);
    return {
      visitor: (subject: SubjectId, replay?: readonly LiveDecisionRecord[]) =>
        game.visitor(subject, replay),
      journal: game.journal,
      journalSize: game.journalSize,
    };
  }

  return { start: () => resume(issuer.issue(), []), resume, shared };
}
