import { decodeOpaqueId, type SpaceId } from "@clockgrove/contracts";
import { canonicalBytes, lookAsVisitor, nameReading } from "@clockgrove/kernel";
import { bytesEqual } from "./canonical-decode.js";
import {
  bindExpedition,
  type ExpeditionAction,
  type ExpeditionEvent,
  type ExpeditionState,
} from "./expedition.js";
import { type ExpeditionCommand, expeditionGames } from "./expedition-session.js";
import { type PlayedAct, playedKey } from "./played-elements.js";
import type {
  GameAction,
  GameAnswer,
  GameEvent,
  Guest,
  PrivateGameDefinition,
  PrivateGamePerson,
  PrivateGameSession,
  Refusal,
} from "./private-game.js";
import {
  CHARACTER_MEMORY_LINES,
  CHARACTER_TEXT_LIMIT,
  type CharacterTalkRequest,
  characterReply,
  journaledReply,
  witnessed,
} from "./private-game-characters.js";
import { trackedRows, trackedSince } from "./private-game-world.js";
import { SCENARIO_LIMITS } from "./scenario/document.js";
import { clonePlain } from "./scenario/support.js";

/**
 * An expedition in the private-game protocol's structured actions and answers. `move` goes
 * through an exit, `pickup` takes the lamp or the treasure, `light` and `extinguish` tend the
 * carried lamp, `refill` fills it from the source by that place's name, and `wait` spends a turn.
 * Every answer says how much light is left, and the words say when it burns low or goes out.
 * A fatal action answers `confirm` with the warning; repeating it confirms, anything else
 * cancels. The journal records each structured action, so resume and replay rebuild the game.
 * The pack's own characters stand where it seeded them: `talk` to one journals its reply, as an
 * ordinary game's does, and spends a turn but no light, and takes nothing back on undo.
 */
export function expeditionSessions(definition: PrivateGameDefinition, home: SpaceId) {
  const { policy, state } = definition;
  const rules = policy.game!.expedition!;
  const bound = bindExpedition(definition, home);
  const hazard = decodeOpaqueId(rules.hazard, "SpaceId");
  const room = (space: SpaceId, world = state) => {
    const look = lookAsVisitor(policy, space, world, [], "public");
    if (!look.ok) throw new Error(`Missing expedition space ${space}`);
    return look;
  };
  const lamp = room(home).entities.find((entity) => entity.id === rules.lightId)!;
  const lights = new Set(policy.entities.filter((item) => item.light).map(({ id }) => id));
  const treasure = room(hazard).entities.find((entity) => entity.id === rules.treasureId)!;
  const sourceName = room(decodeOpaqueId(rules.source, "SpaceId")).name;
  const issued = (guest: Guest) => ({ issue: () => guest });
  const speakers = new Map((policy.game?.characters ?? []).map((c) => [c.id, c]));
  const entityOf = (id: string | undefined) => policy.entities.find((item) => item.id === id);
  const called = (id: string | undefined) => {
    const entity = entityOf(id);
    return entity ? `the ${entity.name}` : "something";
  };
  const inhabitant = (id: string): PrivateGamePerson => {
    const entity = entityOf(id)!;
    return { id, name: entity.name, ...nameReading(entity), kind: "inhabitant" };
  };
  /** A talk to one of the pack's characters at `place`, or why it is refused. */
  function talkPlan(action: Extract<GameAction, { kind: "talk" }>, place: SpaceId) {
    const character = speakers.get(action.characterId);
    if (!character)
      return { code: "unknown-character", reason: "No one here answers to that name." } as const;
    if (character.placeId !== place)
      return {
        code: "not-present",
        reason: `${inhabitant(character.id).name} is not here.`,
      } as const;
    const { topic } = action;
    if (topic !== undefined && (typeof topic !== "string" || topic.length > CHARACTER_TEXT_LIMIT))
      return {
        code: "invalid-action",
        reason: `A topic is at most ${CHARACTER_TEXT_LIMIT} characters.`,
      } as const;
    return character;
  }

  function command(
    action: GameAction,
    available: readonly ExpeditionCommand[],
    s: ExpeditionState,
  ): ExpeditionAction | Refusal {
    const refused = (code: string, reason: string) => ({ code, reason });
    const tend = (act: Extract<PlayedAct, { kind: "hold" | "pour" }>) =>
      bound.elementRefusal(s, act) ?? (playedKey(act) as `hold ${string}` | `pour ${string}`);
    switch (action.kind) {
      case "move":
        return available.includes(`go ${action.exit}`)
          ? `go ${action.exit}`
          : refused("no-exit", "There is no such exit here.");
      case "pickup": {
        // A typed key by the id alone: the expedition selects the thing by it, never by a name.
        const take = `take:${action.objectId}` as const;
        if (available.includes(take)) return take;
        if (action.objectId === treasure.id && s.treasure === s.place && !s.lit)
          return refused(
            "too-dark",
            `The ${lamp.name} is out, so it is too dark to take the ${treasure.name}.`,
          );
        return refused("unavailable", "You cannot take that now.");
      }
      case "light":
      case "extinguish":
        // Only the lamp lights: another target is refused, so it cannot confirm a warning.
        if (action.target !== lamp.id) return refused("unusable", "That does not light.");
        if (available.includes(action.kind)) return action.kind;
        if (s.lamp === "carried" && s.lit === (action.kind === "light"))
          return refused(
            "light-unchanged",
            `The ${lamp.name} is ${action.kind === "light" ? "already lit" : "not lit"}.`,
          );
        return refused("not-held", `You cannot ${action.kind} the ${lamp.name} now.`);
      case "refill":
        if (action.target !== lamp.id) return refused("unusable", "That does not refill.");
        return action.from === sourceName && available.includes("refill")
          ? "refill"
          : refused("unavailable", `You cannot refill the ${lamp.name} here now.`);
      case "use":
        return refused("unknown-use", "Nothing here is used that way.");
      case "wait":
        return "wait";
      case "hold":
        // Asking a person to hold a thing is the ordinary game's.
        if (!("targetId" in action)) break;
        return tend({ kind: "hold", objectId: action.objectId, targetId: action.targetId });
      case "pour":
        return tend({
          kind: "pour",
          objectId: action.objectId,
          ...(action.into !== undefined && { into: action.into }),
        });
      case "referee":
        return refused("referee-off", "The referee is off for this game.");
    }
    return refused("policy-denied", "An expedition has no such action.");
  }

  function session(guest: Guest): PrivateGameSession {
    const { gameId, guestId } = guest;
    const games = expeditionGames(bound, issued(guest), { typed: true });
    let game = games.start();
    let last: readonly ExpeditionEvent[] = [];
    const rows = () => {
      const { lamp: lampAt, treasure: treasureAt, ...rest } = game.view().state;
      return trackedRows(rest, [
        [lamp.id, lampAt],
        [treasure.id, treasureAt],
      ]);
    };
    const began = rows();
    const journal: GameEvent[] = [{ kind: "started", gameId, guestId }];
    const places = new Map<number, string>();
    // The journal positions of the actions undo can still take back, and the active turn
    // before each: a control (a warning, a cancel, undo) is no turn.
    const done: number[] = [];
    const before: number[] = [];
    let turn = 0;
    // Each active turn's journal position and where the player stood before and after it.
    const seen: { position: number; from: SpaceId; to: SpaceId }[] = [];

    function read(refusal?: Refusal, extra?: Partial<GameAnswer>): GameAnswer {
      const { state: s, prompt } = game.view();
      const look = room(s.place, bound.world(s));
      const facts = bound.facts(s);
      const here = (where: SpaceId | "carried") => where === s.place;
      // Only the lamp lights here, so another declared light source is always out.
      const lit = (id: string) =>
        id === lamp.id ? { lit: s.lit } : lights.has(id) ? { lit: false } : {};
      return clonePlain({
        gameId,
        guestId,
        turn,
        score: s.won ? 1 : 0,
        maximumScore: 1,
        outcome: s.won ? "won" : "playing",
        look: {
          ...look,
          // The fixtures from the world, the lamp and the treasure where they are now.
          entities: [
            ...look.entities.filter((entity) => entity.id !== lamp.id && entity.id !== treasure.id),
            ...(here(s.lamp) ? [lamp] : []),
            ...(here(s.treasure) ? [treasure] : []),
          ].map((entity) => ({ ...entity, ...lit(entity.id) })),
        },
        // bindExpedition refuses a space marked dark, so every place an expedition has is in daylight.
        light: "daylight",
        // Each carried thing as its look entry reads.
        inventory: [
          ...(s.lamp === "carried" ? [lamp] : []),
          ...(s.treasure === "carried" ? [treasure] : []),
        ].map(({ id, name, description, ...rest }) => ({
          id,
          name,
          ...nameReading(rest),
          description,
          ...lit(id),
        })),
        people: [...speakers.values()]
          .filter(({ placeId }) => placeId === s.place)
          .map(({ id }) => inhabitant(id)),
        lightLeft: { id: lamp.id, name: lamp.name, left: s.oil, capacity: rules.capacity },
        ...(last.length ? { sounds: sounds(last) } : {}),
        // The place's sky and water and each thing's wetness, heat and contents, as sensed here.
        ...(facts.length ? { facts } : {}),
        ...extra,
        ...(prompt && !refusal ? { refusal: { code: "confirm", reason: prompt.warning } } : {}),
        ...(refusal ? { refusal: { code: refusal.code, reason: refusal.reason } } : {}),
      });
    }
    function sounds(events: readonly ExpeditionEvent[]) {
      return events.flatMap((event) => {
        switch (event.kind) {
          case "low":
            return [`The ${lamp.name} is burning low: ${event.left} of ${rules.capacity} left.`];
          case "out":
            return [`The ${lamp.name} goes out.`];
          case "warning":
            return [event.message];
          case "death":
            return [`You die, drop everything on the ${bound.dropName} and wake at the start.`];
          default:
            return [];
        }
      });
    }
    const remember = (answer: GameAnswer, from = journal.length) => {
      if (answer.look.ok)
        for (let p = from; p <= journal.length; p++) places.set(p, answer.look.name);
      return answer;
    };
    /** A fire already burning at the start reaches the player as the game begins. */
    function begin() {
      const cause = journal.length;
      for (const cue of bound.cues(undefined, game.view().state))
        journal.push({ kind: "perception", cause, perception: { kind: "fire", ...cue } });
      return remember(read(), cause);
    }
    begin();

    function act(action: GameAction): GameAnswer {
      last = [];
      const { state: s, prompt, commands } = game.view();
      if (s.won) return read({ code: "won", reason: "The treasure is home." });
      const limit = turn >= SCENARIO_LIMITS.steps;
      const chosen = limit
        ? { code: "turn-limit", reason: "Undo or start over to continue." }
        : command(action, prompt ? bound.actions(s, true) : commands, s);
      // The journal keeps its own copy of the action: the caller may reuse theirs.
      const recorded = clonePlain(action);
      // Any other action cancels a pending warning, a refused one too, and the journal
      // keeps the cancel so resume and replay cancel it again.
      const cancel = (refusal: Refusal) => {
        journal.push({
          kind: "action",
          action: recorded,
          event: { kind: "expedition", command: "cancel" },
        });
        return remember(read(refusal));
      };
      if (action.kind === "talk" && !limit) {
        const character = talkPlan(action, s.place);
        if ("code" in character) {
          if (!prompt) return read(character);
          game.act("cancel");
          return cancel(character);
        }
        if (prompt) game.act("cancel");
        return talkTo(action, character, s.place);
      }
      if (typeof chosen !== "string") {
        if (!prompt) return read(chosen);
        game.act("cancel");
        return cancel(chosen);
      }
      const cancelled = prompt !== null && prompt.command !== chosen;
      if (cancelled) game.act("cancel");
      const record = game.act(prompt?.command === chosen ? "confirm" : chosen);
      if (!record) {
        const refusal = { code: "policy-denied", reason: "That is not possible now." };
        return cancelled ? cancel(refusal) : read(refusal);
      }
      last = record.events;
      const position = journal.push({
        kind: "action",
        action: recorded,
        // The record keeps the text form a journal has always held, so stored games still resume.
        event: {
          kind: "expedition",
          command: bound.spoken(chosen),
          ...(record.prompt ? { warned: true } : {}),
        },
        ...(record.matter ? { matter: record.matter } : {}),
      });
      // A fire's light, smoke and sound reach the player as they begin.
      for (const cue of bound.cues(s, record.state))
        journal.push({ kind: "perception", cause: position, perception: { kind: "fire", ...cue } });
      // A warning is no turn; a death takes the undo history with it.
      if (!record.prompt) {
        if (record.events.some((event) => event.kind === "death")) {
          done.length = 0;
          before.length = 0;
        } else {
          done.push(position);
          before.push(turn);
        }
        seen.push({ position, from: s.place, to: game.view().state.place });
        turn += 1;
      }
      return remember(read(), position);
    }
    function undo(): GameAnswer {
      last = [];
      // Undo cancels a pending warning first, and the journal keeps that cancel.
      const cancelled = game.view().prompt !== null;
      if (cancelled) game.act("cancel");
      if (!game.view().commands.includes("undo")) {
        if (!cancelled) return read();
        journal.push({ kind: "undo", action: null });
        return remember(read());
      }
      game.act("undo");
      turn = before.pop() ?? 0;
      const undone = done.pop() ?? null;
      // A talk is no expedition turn, so undo takes back only the expedition's own.
      const at = seen.findIndex(({ position }) => position === undone);
      if (at >= 0) seen.splice(at, 1);
      journal.push({ kind: "undo", action: undone });
      return remember(read());
    }
    function startOver(): GameAnswer {
      last = [];
      game = games.start();
      done.length = 0;
      before.length = 0;
      seen.length = 0;
      turn = 0;
      journal.push({ kind: "start-over" });
      return begin();
    }
    /** A talk to one of the pack's characters: the caller's answer resolved, or the journaled one. */
    function talkTo(
      action: Extract<GameAction, { kind: "talk" }>,
      character: NonNullable<ReturnType<typeof speakers.get>>,
      place: SpaceId,
    ): GameAnswer {
      const reply =
        action.reply === undefined
          ? characterReply(character, action.answer)
          : journaledReply(action.reply);
      if (!reply)
        return read({ code: "invalid-action", reason: "That reply is not a character's answer." });
      const { characterId, topic } = action;
      const position = journal.push({
        kind: "action",
        action: { kind: "talk", characterId, ...(topic === undefined ? {} : { topic }), reply },
        event: { kind: "talked", characterId },
      });
      const speaker = inhabitant(characterId);
      journal.push({
        kind: "perception",
        cause: position,
        perception: { kind: "speech", speaker, text: reply.text },
      });
      seen.push({ position, from: place, to: place });
      turn += 1;
      return remember(read(undefined, { speech: [{ speaker, text: reply.text }] }));
    }
    /**
     * What `character` saw of the player's active turns that began or ended in its place, oldest
     * first; an expedition has only daylit places. Things are named as the pack names them.
     */
    function memories(character: NonNullable<ReturnType<typeof speakers.get>>) {
      const where = character.placeId;
      const lines = seen.flatMap(({ position, from, to }) => {
        const entry = journal[position - 1];
        if (entry?.kind !== "action" || (from !== where && to !== where)) return [];
        const { action } = entry;
        const saw = (what: string) => [`I saw the visitor ${what}.`];
        switch (action.kind) {
          case "move":
            return to === where && from !== where
              ? saw("come in")
              : saw(`leave, going ${action.exit}`);
          case "pickup":
            return saw(`take ${called(action.objectId)}`);
          case "light":
          case "extinguish":
            return saw(`${action.kind === "light" ? "light" : "put out"} ${called(lamp.id)}`);
          case "refill":
            return saw(`refill ${called(lamp.id)}`);
          case "hold":
            return "targetId" in action
              ? saw(`hold ${called(action.objectId)} to ${called(action.targetId)}`)
              : [];
          case "pour":
            return saw(
              `pour out ${called(action.objectId)}${action.into === undefined ? "" : ` over ${called(action.into)}`}`,
            );
          case "talk":
            return witnessed(entry, character, true, called);
          default:
            return [];
        }
      });
      return lines.slice(-CHARACTER_MEMORY_LINES);
    }
    function characterTalk(input: { readonly characterId: string; readonly topic?: string }) {
      const { characterId, topic } = input;
      const { state: s } = game.view();
      const talk = { kind: "talk", characterId, ...(topic !== undefined && { topic }) } as const;
      const character = s.won
        ? ({ code: "won", reason: "The treasure is home." } as const)
        : talkPlan(talk, s.place);
      if ("code" in character)
        return { ok: false, refusal: { code: character.code, reason: character.reason } } as const;
      const request: CharacterTalkRequest = {
        characterId,
        name: inhabitant(characterId).name,
        persona: character.persona,
        speech: character.speech,
        knew: [...(character.knew ?? [])],
        memories: memories(character),
        question: topic ?? "",
      };
      return clonePlain({ ok: true, request } as const);
    }
    /**
     * Whether the expedition would take `action` now as a turn: not a refusal, and not a fatal
     * turn that would first answer `confirm` (repeating a pending warning confirms it).
     */
    function accepts(action: GameAction) {
      const { state: s, prompt, commands } = game.view();
      if (s.won || turn >= SCENARIO_LIMITS.steps) return false;
      if (action.kind === "talk") return !("code" in talkPlan(action, s.place));
      const chosen = command(action, prompt ? bound.actions(s, true) : commands, s);
      if (typeof chosen !== "string") return false;
      if (prompt?.command === chosen) return true;
      const next = bound.turn(s, chosen);
      return next !== undefined && !next.events.some((event) => event.kind === "death");
    }
    return {
      read: () => read(),
      accepts,
      act: (action) => act(action),
      // What burned here comes back only by undo or starting over.
      refereeElements: () => (game.view().state.elements ? { burned: [] } : undefined),
      characterTalk,
      undo,
      startOver,
      why: () =>
        game.view().state.won
          ? [{ id: treasure.id, cause: done.at(-1)!, event: { kind: "moved", spaceId: home } }]
          : [],
      hint: () => ({ refusal: { code: "hints-off", reason: "This expedition offers no hints." } }),
      hintCosts: () => [],
      history: () =>
        journal.map((entry, index) => ({ entry: clonePlain(entry), place: places.get(index + 1) })),
      whySounds: () => [],
      snapshot: () => clonePlain({ ...read(), journal }),
      gameRows: () => trackedSince(began, rows()),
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
    const began = [...game.gameRows().all()];
    return { ...game, gameRows: () => trackedSince(began, [...game.gameRows().all()]) };
  }

  return { start: (guest: Guest) => session(guest), restore };
}
