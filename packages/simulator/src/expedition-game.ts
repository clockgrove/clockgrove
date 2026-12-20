import { decodeOpaqueId, type ObjectId, type SpaceId } from "@clockgrove/contracts";
import { canonicalBytes, lookAsVisitor } from "@clockgrove/kernel";
import { bytesEqual } from "./canonical-decode.js";
import { bindExpedition, type ExpeditionAction, type ExpeditionEvent } from "./expedition.js";
import { type ExpeditionCommand, expeditionGames } from "./expedition-session.js";
import type {
  GameAction,
  GameAnswer,
  GameEvent,
  Guest,
  PrivateGameDefinition,
  PrivateGameSession,
  Refusal,
} from "./private-game.js";
import { clonePlain } from "./scenario/support.js";

/**
 * An expedition in the private-game protocol's structured actions and answers. `move` goes
 * through an exit, `pickup` takes the lamp or the treasure, `light` and `extinguish` tend the
 * carried lamp, `use` with the lamp as tool and target refills it, and `wait` spends a turn.
 * A fatal action answers `confirm` with the warning; repeating it confirms, anything else
 * cancels. The journal records each structured action, so resume and replay rebuild the game.
 */
export function expeditionSessions(definition: PrivateGameDefinition, home: SpaceId) {
  const { policy, state } = definition;
  const rules = policy.game!.expedition!;
  const bound = bindExpedition(definition, home);
  const hazard = decodeOpaqueId(rules.hazard, "SpaceId");
  const room = (space: SpaceId) => {
    const look = lookAsVisitor(policy, space, state);
    if (!look.ok) throw new Error(`Missing expedition space ${space}`);
    return look;
  };
  const lamp = room(home).entities.find((entity) => entity.id === rules.lightId)!;
  const treasure = room(hazard).entities.find((entity) => entity.id === rules.treasureId)!;
  const issued = (guest: Guest) => ({ issue: () => guest });

  function command(
    action: GameAction,
    available: readonly ExpeditionCommand[],
  ): ExpeditionAction | Refusal {
    const refused = (code: string, reason: string) => ({ code, reason });
    switch (action.kind) {
      case "move":
        return available.includes(`go ${action.exit}`)
          ? `go ${action.exit}`
          : refused("no-exit", `There is no way ${action.exit} you can take now.`);
      case "pickup": {
        const thing = [lamp, treasure].find((entity) => entity.id === action.objectId);
        return thing && available.includes(`take ${thing.name}`)
          ? `take ${thing.name}`
          : refused("unavailable", "You cannot take that now.");
      }
      case "light":
      case "extinguish":
        return available.includes(action.kind)
          ? action.kind
          : refused("not-held", `You cannot ${action.kind} the ${lamp.name} now.`);
      case "use":
        return action.toolId === lamp.id &&
          action.targetId === lamp.id &&
          available.includes("refill")
          ? "refill"
          : refused("unknown-use", `Only the ${lamp.name} refills, at the source.`);
      case "wait":
        return "wait";
      case "referee":
        return refused("referee-off", "The referee is off for this game.");
      default:
        return refused("policy-denied", "An expedition has no such action.");
    }
  }

  function session(guest: Guest): PrivateGameSession {
    const { gameId, guestId } = guest;
    const games = expeditionGames(bound, issued(guest));
    let game = games.start();
    let last: readonly ExpeditionEvent[] = [];
    const journal: GameEvent[] = [{ kind: "started", gameId, guestId }];
    const places = new Map<number, string>();
    // The journal positions of the actions undo can still take back.
    const done: number[] = [];

    function read(refusal?: Refusal, extra?: Partial<GameAnswer>): GameAnswer {
      const { state: s, prompt } = game.view();
      const look = room(s.place);
      const here = (where: SpaceId | "carried") => where === s.place;
      const turn = game.journal().at(-1)?.position ?? 0;
      return clonePlain({
        gameId,
        guestId,
        turn,
        score: s.won ? 1 : 0,
        maximumScore: 1,
        outcome: s.won ? "won" : "playing",
        look: {
          ...look,
          entities: look.entities.filter(
            (entity) =>
              (entity.id !== lamp.id || here(s.lamp)) &&
              (entity.id !== treasure.id || here(s.treasure)),
          ),
        },
        inventory: [
          ...(s.lamp === "carried" ? [lamp.id] : []),
          ...(s.treasure === "carried" ? [treasure.id] : []),
        ] as ObjectId[],
        people: [],
        ...(last.length ? { sounds: sounds(last) } : {}),
        ...extra,
        ...(prompt && !refusal ? { refusal: { code: "confirm", reason: prompt.warning } } : {}),
        ...(refusal ? { refusal: { code: refusal.code, reason: refusal.reason } } : {}),
      });
    }
    function sounds(events: readonly ExpeditionEvent[]) {
      return events.flatMap((event) =>
        event.kind === "warning"
          ? [event.message]
          : event.kind === "death"
            ? [`You die, drop everything on the ${bound.dropName} and wake at the start.`]
            : [],
      );
    }
    const remember = (answer: GameAnswer) => {
      if (answer.look.ok) places.set(journal.length, answer.look.name);
      return answer;
    };
    remember(read());

    function act(action: GameAction): GameAnswer {
      last = [];
      const { state: s, prompt, commands } = game.view();
      if (s.won) return read({ code: "won", reason: "The treasure is home." });
      const chosen = command(action, prompt ? bound.actions(s) : commands);
      if (typeof chosen !== "string") return read(chosen);
      if (prompt && prompt.command !== chosen) game.act("cancel");
      const record = game.act(prompt?.command === chosen ? "confirm" : chosen);
      if (!record) return read({ code: "policy-denied", reason: "That is not possible now." });
      last = record.events;
      done.push(
        journal.push({ kind: "action", action, event: { kind: "expedition", command: chosen } }),
      );
      return remember(read());
    }
    function undo(): GameAnswer {
      last = [];
      if (!game.view().commands.includes("undo")) return read();
      game.act("undo");
      journal.push({ kind: "undo", action: done.pop() ?? null });
      return remember(read());
    }
    function startOver(): GameAnswer {
      last = [];
      game = games.start();
      done.length = 0;
      journal.push({ kind: "start-over" });
      return remember(read());
    }
    return {
      read: () => read(),
      act: (action) => act(action),
      undo,
      startOver,
      why: () => [],
      hint: () => ({ refusal: { code: "hints-off", reason: "This expedition offers no hints." } }),
      hintCosts: () => [],
      history: () =>
        journal.map((entry, index) => ({ entry: clonePlain(entry), place: places.get(index + 1) })),
      whySounds: () => [],
      snapshot: () => clonePlain({ ...read(), journal }),
    };
  }

  /** Rebuild a game from its journal, refusing one whose recorded facts differ. */
  function restore(history: readonly GameEvent[]): PrivateGameSession {
    const start = history[0];
    if (start?.kind !== "started") throw new Error("Missing game start");
    const game = session({ gameId: start.gameId, guestId: start.guestId });
    for (const entry of history) {
      if (entry.kind === "action") game.act(entry.action);
      else if (entry.kind === "undo") game.undo();
      else if (entry.kind === "start-over") game.startOver();
    }
    if (!bytesEqual(canonicalBytes(history), canonicalBytes(game.snapshot().journal)))
      throw new Error("Inconsistent game journal");
    return game;
  }

  return { start: (guest: Guest) => session(guest), restore };
}
