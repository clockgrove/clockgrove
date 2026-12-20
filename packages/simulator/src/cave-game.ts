import { decodeOpaqueId, type SpaceId } from "@clockgrove/contracts";
import { canonicalBytes } from "@clockgrove/kernel";
import { bytesEqual } from "./canonical-decode.js";
import { bindCave, type CaveState } from "./cave.js";
import type {
  EarnedPoint,
  GameAction,
  GameAnswer,
  GameEvent,
  Guest,
  PrivateGameDefinition,
  PrivateGamePerception,
  PrivateGamePerson,
  PrivateGameSession,
  Refusal,
} from "./private-game.js";
import { SCENARIO_LIMITS } from "./scenario/document.js";
import { clonePlain } from "./scenario/support.js";

interface Turn {
  readonly state: CaveState;
  readonly action: number;
  readonly earned: readonly EarnedPoint[];
}

type ActionEntry = Extract<GameEvent, { kind: "action" }>;

interface Plan {
  readonly action: GameAction;
  readonly event: ActionEntry["event"];
  readonly command: string;
  readonly refused?: (reason: string) => Refusal;
  readonly said?: string;
}

const deny = (code: string, reason: string): Refusal => ({ code, reason });
const policyDenied = (reason: string) => deny("policy-denied", reason);

/** Play a `game.cave` pack through the private game session interface, with fixed choices. */
export function caveSessions(definition: PrivateGameDefinition, home: SpaceId) {
  const cave = bindCave(definition, home);
  const { policy, state: seed } = definition;
  const rules = policy.game?.cave;
  if (!rules) throw new Error("Expected cave rules");
  const {
    items,
    treasures,
    lightId,
    decisions: { tinker, hermit },
  } = rules;
  const rooms = new Map(policy.spaces.map((room) => [room.id, room]));
  const entities = new Map(policy.entities.map((entity) => [entity.id, entity]));
  const index = new Map(items.map((item, i) => [item.id, i]));
  const origin = new Map<string, string>(
    seed.entities.map((entity) => [entity.objectId, entity.spaceId]),
  );
  const name = (id: string) => entities.get(id)?.name ?? id;
  const characters = policy.entities
    .filter(({ id }) => id === hermit.actorId || id === tinker.actorId)
    .map(({ id, name }): PrivateGamePerson => ({ id, name, kind: "inhabitant" }));
  const person = (id: string) => characters.find((character) => character.id === id)!;
  const roomOf = (s: CaveState, id: string) =>
    id === tinker.actorId ? tinker.route[s.phase]! : origin.get(id)!;
  const fixtures = policy.entities.filter(
    ({ id }) => !index.has(id) && !characters.some((character) => character.id === id),
  );

  function session({ gameId, guestId }: Guest): PrivateGameSession {
    decodeOpaqueId(guestId, "WorldPersonaId");
    decodeOpaqueId(gameId, "GameId");
    const actor = guestId;
    const guest: PrivateGamePerson = { id: guestId, name: "you", kind: "visitor" };
    const turns: Turn[] = [{ state: cave.initial(), action: 0, earned: [] }];
    const journal: GameEvent[] = [{ kind: "started", gameId, guestId }];
    const current = () => turns[turns.length - 1]!;
    const place = (s: CaveState) => s.visitors.find((v) => v.actor === actor)?.place ?? home;
    function holds(s: CaveState, id: string) {
      const loc = index.has(id) ? s.locations[index.get(id)!] : undefined;
      return typeof loc === "object" && "holder" in loc && loc.holder === actor;
    }
    function loose(s: CaveState, id: string, room: string) {
      const loc = index.has(id) ? s.locations[index.get(id)!] : undefined;
      return typeof loc === "object" && "room" in loc && loc.room === room;
    }
    const present = (s: CaveState, where: string) =>
      characters.filter(({ id }) => roomOf(s, id) === where);

    function read(refusal?: Refusal, speech?: GameAnswer["speech"]): GameAnswer {
      const { state: s, earned } = current();
      const where = place(s);
      const room = rooms.get(where)!;
      const seen = [
        ...items.filter(({ id }) => loose(s, id, where)).map(({ id }) => entities.get(id)!),
        ...fixtures.filter(({ id }) => origin.get(id) === where),
      ];
      return clonePlain({
        gameId,
        guestId,
        turn: turns.length - 1,
        score: earned.length,
        maximumScore: treasures.length,
        outcome: s.won ? "won" : "playing",
        look: {
          ok: true,
          spaceId: decodeOpaqueId(where, "SpaceId"),
          name: room.name,
          description: room.description,
          exits: room.exits.map((exit) => ({
            name: exit.name,
            to: decodeOpaqueId(exit.to, "SpaceId"),
            destination: rooms.get(exit.to)!.name,
          })),
          entities: seen.map((entity) => ({
            id: decodeOpaqueId(entity.id, "ObjectId"),
            name: entity.name,
            description: entity.description,
          })),
        },
        inventory: items
          .filter(({ id }) => holds(s, id))
          .map(({ id }) => decodeOpaqueId(id, "ObjectId")),
        people: present(s, where),
        ...(speech?.length ? { speech } : {}),
        ...(refusal ? { refusal: { code: refusal.code, reason: refusal.reason } } : {}),
      });
    }

    function plan(input: GameAction, s: CaveState): Plan | Refusal {
      const where = place(s);
      const room = rooms.get(where)!;
      switch (input.kind) {
        case "move": {
          const exit = room.exits.find((e) => e.name === input.exit);
          if (!exit) return deny("no-exit", "There is no such exit here.");
          return {
            action: { kind: "move", exit: input.exit },
            event: { kind: "moved", spaceId: exit.to },
            command: `go ${exit.name}`,
            refused: (reason) =>
              rooms.get(exit.to)?.dark && reason.startsWith("Light your lantern")
                ? deny("too-dark", reason)
                : deny("entry-denied", reason),
          };
        }
        case "pickup": {
          const { objectId } = input;
          if (!loose(s, objectId, where)) {
            const anchored =
              fixtures.some(({ id }) => id === objectId && origin.get(id) === where) ||
              present(s, where).some(({ id }) => id === objectId);
            return anchored
              ? deny("anchored", "That object is fixed in place.")
              : deny("unknown-target", "There is no such thing here.");
          }
          return {
            action: { kind: "pickup", objectId },
            event: { kind: "pickup", objectId },
            command: `take ${name(objectId)}`,
          };
        }
        case "drop": {
          const { objectId } = input;
          if (!holds(s, objectId)) return deny("not-held", "You are not carrying that object.");
          if (where !== home) return policyDenied("You can leave things only at home.");
          return {
            action: { kind: "drop", objectId },
            event: { kind: "drop", objectId },
            command: `${treasures.includes(objectId) ? "deposit" : "drop"} ${name(objectId)}`,
          };
        }
        case "use": {
          const { toolId, targetId, use } = input;
          if (!holds(s, toolId)) return deny("not-held", "You are not carrying that object.");
          return {
            action: { kind: "use", toolId, targetId, use },
            event: { kind: "use", targetId, use },
            command: `use ${name(toolId)} on ${name(targetId)}`,
            refused: (reason) => deny("target-unsupported", reason),
          };
        }
        case "light": {
          const { target } = input;
          if (!holds(s, target)) return deny("not-held", "You are not carrying that object.");
          if (target !== lightId) return deny("unusable", "That does not light.");
          return {
            action: { kind: "light", target },
            event: { kind: "sensed", sense: "light" },
            command: "light",
            refused: (reason) => deny("unusable", reason),
          };
        }
        case "listen":
          return {
            action: { kind: "listen" },
            event: { kind: "sensed", sense: "listen" },
            command: "listen",
          };
        case "wait":
          return { action: { kind: "wait" }, event: { kind: "waited" }, command: "wait" };
        case "say":
          return {
            action: { kind: "say", text: input.text },
            event: { kind: "said" },
            command: "wait",
            said: input.text,
          };
        case "talk": {
          const { characterId, topic } = input;
          if (!characters.some(({ id }) => id === characterId))
            return deny("unknown-character", "No one here answers to that name.");
          if (roomOf(s, characterId) !== where)
            return deny("not-present", `The ${name(characterId)} is not here.`);
          return {
            action: { kind: "talk", characterId, ...(topic === undefined ? {} : { topic }) },
            event: { kind: "talked", characterId },
            command: characterId === hermit.actorId ? "talk" : "corner tinker",
          };
        }
        case "give": {
          const { objectId, characterId } = input;
          if (!characters.some(({ id }) => id === characterId))
            return deny("unknown-character", "No one here answers to that name.");
          if (!holds(s, objectId)) return deny("not-held", "You are not carrying that object.");
          if (roomOf(s, characterId) !== where)
            return deny("not-present", `The ${name(characterId)} is not here.`);
          if (characterId !== hermit.actorId || objectId !== hermit.forkId)
            return deny(
              "declined",
              `The ${name(characterId)} does not take the ${name(objectId)}.`,
            );
          return {
            action: { kind: "give", objectId, characterId },
            event: { kind: "gave", objectId, characterId },
            command: `return ${name(objectId)}`,
          };
        }
        case "put":
        case "touch":
        case "extinguish":
          return policyDenied("This cave does not allow that.");
        default:
          throw new Error("Unknown game action");
      }
    }

    function perceive(before: CaveState, after: CaveState, events: CaveEvents, said?: string) {
      const here = place(after);
      const seen: PrivateGamePerception[] = [];
      if (said !== undefined) seen.push({ kind: "speech", speaker: guest, text: said });
      for (const event of events) {
        if (event.kind === "speech")
          seen.push({ kind: "speech", speaker: person(hermit.actorId), text: event.message });
        else if (event.kind === "corner")
          seen.push({ kind: "act", person: person(tinker.actorId), text: event.message });
        else if (event.kind === "walk") {
          const was = tinker.route[before.phase] === here;
          const is = event.place === here;
          if (was !== is)
            seen.push({ kind: is ? "arrived" : "left", person: person(tinker.actorId) });
        } else if (event.kind === "exchange" && event.place === here)
          seen.push({
            kind: "act",
            person: person(tinker.actorId),
            text: `The tinker takes the ${name(event.itemId)} and leaves the ${name(event.trinketId)}.`,
          });
      }
      return seen;
    }

    // Keep the room at each journal position, including visits later undone or reset.
    const places = new Map<number, string>();
    function remember(from: number, answer: GameAnswer) {
      if (answer.look.ok)
        for (let p = from; p <= journal.length; p++) places.set(p, answer.look.name);
      return answer;
    }
    remember(1, read());

    function act(input: GameAction): GameAnswer {
      const before = current();
      if (before.state.won) return read(deny("won", "All treasures are home."));
      if (turns.length > SCENARIO_LIMITS.steps)
        return read(deny("turn-limit", "Undo or start over to continue."));
      const planned = plan(input, before.state);
      if ("code" in planned) return read(planned);
      const result = cave.turn(before.state, planned.command, actor);
      if (!result.ok) return read((planned.refused ?? policyDenied)(result.reason));
      const cause = journal.push({ kind: "action", action: planned.action, event: planned.event });
      const perceptions = perceive(before.state, result.state, result.events, planned.said);
      for (const perception of perceptions) journal.push({ kind: "perception", cause, perception });
      const earned = [...before.earned];
      for (const event of result.events)
        if (event.kind === "deposit" && event.actor === actor)
          earned.push({ id: event.itemId, cause, event: { kind: "drop", objectId: event.itemId } });
      turns.push({ state: result.state, action: cause, earned });
      const speech = perceptions.flatMap((p) =>
        p.kind === "speech" ? [{ speaker: p.speaker, text: p.text }] : [],
      );
      return remember(cause, read(undefined, speech));
    }
    function undo() {
      const removed = turns.length > 1 ? turns.pop() : undefined;
      journal.push({ kind: "undo", action: removed?.action ?? null });
      return remember(journal.length, read());
    }
    function startOver() {
      turns.length = 1;
      journal.push({ kind: "start-over" });
      return remember(journal.length, read());
    }
    return {
      read: () => read(),
      act,
      undo,
      startOver,
      why: () => clonePlain([...current().earned]),
      hint: () => ({ refusal: { code: "hints-off", reason: "This cave offers no hints." } }),
      hintCosts: () => [],
      history: () =>
        journal.map((entry, index) => ({ entry: clonePlain(entry), place: places.get(index + 1) })),
      whySounds: () => [],
      snapshot: () => clonePlain({ ...read(), journal }),
    };
  }

  function restore(history: readonly GameEvent[]) {
    const start = history[0];
    if (start?.kind !== "started") throw new Error("Missing game start");
    const game = session(start);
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

type CaveEvents = Extract<ReturnType<ReturnType<typeof bindCave>["turn"]>, { ok: true }>["events"];
