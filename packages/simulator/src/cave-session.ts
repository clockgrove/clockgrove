import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  canonicalBytes,
  type LiveDecisionPoint,
  type LiveDecisionRecord,
  replayLiveDecision,
  resolveLiveDecision,
} from "@clockgrove/kernel";
import { bytesEqual } from "./canonical-decode.js";
import type { bindCave, CaveEvent, CaveTurn } from "./cave.js";
import type { ElementChange } from "./elements.js";
import type { GameIssuer } from "./private-game.js";

type Guest = ReturnType<GameIssuer["issue"]>;

/**
 * What a character knows when it chooses: the name of the visitor who acted ("Visitor 2" when they
 * gave none, never a guest id) and what the character itself perceived in its own place.
 */
export interface CharacterContext {
  readonly visitor: string;
  readonly perceived: readonly string[];
}

export type CaveChooser = (
  point: LiveDecisionPoint,
  context: CharacterContext,
) => Promise<string | null>;

/** One accepted command or decision-bearing refusal. Turn indexes the journal. */
export interface CaveRecord {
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
    budget: "Budget spent, using the fallback",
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

/** A text game's one visitor, as its characters know them. */
const SOLO = "Visitor 1";

/** Only the trusted host may open a game or bind a guest. */
export function caveGames(cave: ReturnType<typeof bindCave>, issuer: GameIssuer) {
  function resume({ gameId, guestId }: Guest, history: readonly CaveRecord[]) {
    decodeOpaqueId(gameId, "GameId");
    const actor = decodeOpaqueId(guestId, "WorldPersonaId");
    const records: CaveRecord[] = [];
    let state = cave.initial();
    function commit(command: string, result: CaveTurn, decisions: LiveDecisionRecord[]) {
      if (!result.ok && !decisions.length) return result;
      const record: CaveRecord = {
        gameId,
        actor,
        turn: records.length + 1,
        command,
        message: result.ok ? result.message : result.reason,
        events: result.ok ? result.events : [],
        ...(decisions.length && { decisions }),
        ...(result.ok && result.matter && { matter: result.matter }),
      };
      records.push(record);
      if (!result.ok) return result;
      state = result.state;
      return { ok: true, record: structuredClone(record) } as const;
    }
    function act(command: string, replay?: readonly LiveDecisionRecord[]) {
      const steps = cave.steps(state, command, actor, SOLO);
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
      const steps = cave.steps(state, command, actor, SOLO);
      const decisions: LiveDecisionRecord[] = [];
      let step = steps.next();
      while (!step.done) {
        let answer: string | null;
        try {
          answer = await choose(structuredClone(step.value), { visitor: SOLO, perceived: [] });
        } catch {
          answer = null;
        }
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
    for (const record of history) {
      const index = records.length;
      act(record.command, record.decisions);
      const actual = records[index];
      if (!actual || !bytesEqual(canonicalBytes(actual), canonicalBytes(record)))
        throw new Error("Inconsistent cave journal");
    }
    return {
      gameId,
      guestId,
      act: (command: string) => act(command),
      actLive,
      why,
      view: () => cave.view(state, actor),
      state: () => structuredClone(state),
      journalSize: () => records.length,
      journal: (): readonly CaveRecord[] => structuredClone(records),
    };
  }

  return { start: () => resume(issuer.issue(), []), resume };
}
