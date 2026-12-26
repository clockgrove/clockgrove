import { decodeOpaqueId, type SpaceId } from "@clockgrove/contracts";
import {
  canonicalBytes,
  type LiveDecisionPoint,
  type LiveDecisionRecord,
  nameReading,
  replayLiveDecision,
  resolveLiveDecision,
} from "@clockgrove/kernel";
import type { PrivateGameCharacter } from "@clockgrove/world-pack-sdk";
import { bytesEqual } from "./canonical-decode.js";
import { bindCave, type CaveState, type CaveTurn } from "./cave.js";
import { called, capitalized, normalize } from "./cave-commands.js";
import {
  type CaveChooser,
  type CaveRecord,
  explain,
  type PlayerScope,
  tell,
} from "./cave-session.js";
import { conditionWords, sealedLock } from "@clockgrove/kernel";
import { type PlayedAct, playedKey } from "./played-elements.js";
import type {
  EarnedPoint,
  GameAction,
  GameAnswer,
  GameEvent,
  GameStanding,
  GameVisitor,
  Guest,
  PrivateGameDefinition,
  PrivateGameFeedEntry,
  PrivateGameFeedPerception,
  PrivateGameLight,
  PrivateGamePerception,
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
  witnessed as remembered,
} from "./private-game-characters.js";
import { ordinalOf, ownJournal, personOf, rememberedNames } from "./private-game-visitors.js";
import { type GameRow, trackedRows, trackedSince } from "./private-game-world.js";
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
  /** The typed move a solo game takes, by its ids: no name is ever matched. */
  readonly key: string;
  readonly refused?: (reason: string) => Refusal;
  readonly said?: string;
  /** A talk to one of the pack's own characters, answered outside the cave's rules. */
  readonly character?: PrivateGameCharacter;
}

const deny = (code: string, reason: string): Refusal => ({ code, reason });
const policyDenied = (reason: string) => deny("policy-denied", reason);

/** The recorded choice `saved` made again on `point`, its menu regenerated for another guest. */
function rebindLiveDecision(point: LiveDecisionPoint, saved: LiveDecisionRecord) {
  if (saved.pointId !== point.pointId) throw new Error("Inconsistent decision journal");
  const answer =
    saved.status === "picked"
      ? saved.modelChoice
      : saved.status === "unavailable"
        ? null
        : saved.status === "invalid"
          ? "\u0000"
          : undefined;
  const record = resolveLiveDecision(point, answer);
  if (record.choice !== saved.choice) throw new Error("Inconsistent decision journal");
  return record;
}

/** Run one cave command, taking each character choice from `decide`. */
function run(
  steps: Generator<LiveDecisionPoint, CaveTurn, string>,
  decide: (point: LiveDecisionPoint, index: number) => LiveDecisionRecord,
) {
  const decisions: LiveDecisionRecord[] = [];
  let step = steps.next();
  while (!step.done) {
    const record = decide(step.value, decisions.length);
    decisions.push(record);
    step = steps.next(record.choice);
  }
  return { result: step.value, decisions };
}

/** The refusals a cave shares with every private game. */
export interface CaveRefusals {
  readonly left: Refusal;
  readonly shared: Refusal;
  readonly lastVisitor: Refusal;
  readonly notStarter: Refusal;
  readonly unknownVisitor: Refusal;
}

/** Play a `game.cave` pack through the private game session interface, alone or together. */
export function caveSessions(
  definition: PrivateGameDefinition,
  home: SpaceId,
  refusals: CaveRefusals,
) {
  const cave = bindCave(definition, home);
  const { policy, state: seed } = definition;
  const rules = policy.game?.cave;
  if (!rules) throw new Error("Expected cave rules");
  const {
    items,
    treasures,
    lightId,
    guards,
    decisions: { tinker, hermit },
  } = rules;
  const rooms = new Map(policy.spaces.map((room) => [room.id, room]));
  const entities = new Map(policy.entities.map((entity) => [entity.id, entity]));
  const index = new Map(items.map((item, i) => [item.id, i]));
  const origin = new Map<string, string>(
    seed.entities.map((entity) => [entity.objectId, entity.spaceId]),
  );
  /** A refusal's reading of a thing by id: never the id itself. */
  const the = (id: string) => {
    const entity = entities.get(id);
    return entity ? called(entity) : "that thing";
  };
  const The = (id: string) => capitalized(the(id));
  const collector = The(tinker.actorId);
  // The pack's own characters stand where it seeded them and answer talk from what they perceived.
  const speakers = new Map((policy.game?.characters ?? []).map((c) => [c.id, c]));
  const characters = policy.entities
    .filter(({ id }) => id === hermit.actorId || id === tinker.actorId || speakers.has(id))
    .map(
      (entity): PrivateGamePerson => ({
        id: entity.id,
        name: entity.name,
        ...nameReading(entity),
        kind: "inhabitant",
      }),
    );
  const person = (id: string) => characters.find((character) => character.id === id)!;
  const roomOf = (s: CaveState, id: string) =>
    id === tinker.actorId ? tinker.route[s.phase]! : origin.get(id)!;
  const fixtures = policy.entities.filter(
    ({ id }) => !index.has(id) && !characters.some((character) => character.id === id),
  );
  const place = (s: CaveState, actor: string) =>
    s.visitors.find((v) => v.actor === actor)?.place ?? home;
  function holds(s: CaveState, actor: string, id: string) {
    const loc = index.has(id) ? s.locations[index.get(id)!] : undefined;
    return typeof loc === "object" && "holder" in loc && loc.holder === actor;
  }
  function loose(s: CaveState, id: string, room: string) {
    const loc = index.has(id) ? s.locations[index.get(id)!] : undefined;
    return typeof loc === "object" && "room" in loc && loc.room === room;
  }
  const present = (s: CaveState, where: string) =>
    characters.filter(({ id }) => roomOf(s, id) === where);

  /** What the visitor `actor` perceives in `s`: the room, what they carry and who is there. */
  function scene(s: CaveState, actor: string) {
    const where = place(s, actor);
    const room = rooms.get(where)!;
    const seen = [
      ...items.filter(({ id }) => loose(s, id, where)).map(({ id }) => entities.get(id)!),
      ...fixtures.filter(({ id }) => origin.get(id) === where),
    ];
    const burning = holds(s, actor, lightId) && s.lit;
    const view = (entity: (typeof policy.entities)[number]) => ({
      id: decodeOpaqueId(entity.id, "ObjectId"),
      name: entity.name,
      ...nameReading(entity),
      description: entity.description,
      // A loose lantern is out: the cave puts it out whenever it leaves a hand. Only the lantern
      // lights here, so another declared light source is always out.
      ...((entity.id === lightId || entity.light) && { lit: entity.id === lightId && burning }),
    });
    const facts = cave.facts(s, actor);
    return {
      look: {
        ok: true as const,
        spaceId: decodeOpaqueId(where, "SpaceId"),
        name: room.name,
        ...nameReading(room),
        description: room.description,
        exits: room.exits.map((exit) => {
          const destination = rooms.get(exit.to)!;
          const { proper, article } = nameReading(destination);
          return {
            name: exit.name,
            to: decodeOpaqueId(exit.to, "SpaceId"),
            destination: destination.name,
            ...(proper && { destinationProper: proper }),
            ...(article !== undefined && { destinationArticle: article }),
          };
        }),
        entities: seen.map(view),
      },
      // Each carried thing as its look entry reads.
      inventory: items
        .filter(({ id }) => holds(s, actor, id))
        .map(({ id }) => view(entities.get(id)!)),
      people: present(s, where),
      // As the cave's own view decides it: a dark room is lit only by the actor's own lit lantern.
      light: (!room.dark ? "daylight" : burning ? "lantern" : "dark") as PrivateGameLight,
      // The place's sky and water and each thing's wetness, heat and contents, as sensed here.
      ...(facts.length && { facts }),
    };
  }

  /** A pour, a hold or a putting back: the turn it takes, or why the elements turn it down. */
  function planElement(
    s: CaveState,
    actor: string,
    act: PlayedAct,
    { action, event }: Pick<Plan, "action" | "event">,
    over?: boolean,
  ): Plan | Refusal {
    return cave.elementRefusal(s, actor, act, over) ?? { action, event, key: playedKey(act) };
  }

  /** What `actor` sees shut each way out of a lit room, and what they can call back from home. */
  function refereeView(s: CaveState, actor: string) {
    const { look, light } = scene(s, actor);
    const ways = new Map<string, string>();
    if (light !== "dark")
      guards.forEach((guard, i) => {
        if (guard.from !== look.spaceId) return;
        const way = `the way ${guard.exit}`;
        if ("keyId" in guard) {
          const lock = sealedLock(`${guard.from}\n${guard.exit}`, guard.keyId);
          ways.set(
            guard.exit,
            `${conditionWords(lock, "fastened", way)} It asks for its key: going through with the key unlocks it.`,
          );
        } else if ("targetId" in guard && !s.opened.includes(i))
          ways.set(guard.exit, `${The(guard.targetId)} holds ${way} shut.`);
      });
    const recalls =
      look.spaceId === home
        ? items.flatMap(({ id }, i) => {
            const at = s.locations[i];
            const taken = typeof at === "object" && "holder" in at && at.holder !== actor;
            return taken || s.left?.includes(id) ? [{ id, name: entities.get(id)!.name }] : [];
          })
        : [];
    return { ways, recalls };
  }

  /** What the elements add to a referee's menu, or undefined when the pack sorts nothing. */
  function refereeElements(s: CaveState, actor: string, over: boolean) {
    if (!s.elements) return undefined;
    const burned = policy.entities.filter(
      ({ id }) => !cave.elementRefusal(s, actor, { kind: "restore", objectId: id }, over),
    );
    return { burned: burned.map(({ id, name }) => ({ id, name })) };
  }

  function plan(input: GameAction, s: CaveState, actor: string, over: boolean): Plan | Refusal {
    const where = place(s, actor);
    const room = rooms.get(where)!;
    switch (input.kind) {
      case "move": {
        const exit = room.exits.find((e) => e.name === input.exit);
        if (!exit) return deny("no-exit", "There is no such exit here.");
        return {
          action: { kind: "move", exit: input.exit },
          event: { kind: "moved", spaceId: exit.to },
          key: `go:${exit.name}`,
          refused: (reason) =>
            reason === cave.darkness ? deny("too-dark", reason) : deny("entry-denied", reason),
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
          key: `take:${objectId}`,
        };
      }
      case "drop": {
        const { objectId } = input;
        if (!holds(s, actor, objectId))
          return deny("not-held", "You are not carrying that object.");
        if (where !== home) return policyDenied("You can leave things only at home.");
        return {
          action: { kind: "drop", objectId },
          event: { kind: "drop", objectId },
          key: `drop:${objectId}`,
        };
      }
      case "deposit": {
        const { objectId } = input;
        if (!holds(s, actor, objectId))
          return deny("not-held", "You are not carrying that object.");
        if (where !== home) return policyDenied("You can deposit treasures only at home.");
        if (!treasures.includes(objectId))
          return deny("unusable", `${The(objectId)} is no treasure to deposit.`);
        return {
          action: { kind: "deposit", objectId },
          event: { kind: "drop", objectId },
          key: `deposit:${objectId}`,
        };
      }
      case "use": {
        const { toolId, targetId, use } = input;
        if (!holds(s, actor, toolId)) return deny("not-held", "You are not carrying that object.");
        // Only a guard's own tool opens its own target in the guard's room. Two exits there
        // may share a target with different tools, so the whole pair picks the guard.
        const here = guards.filter(
          (g) => "targetId" in g && "toolId" in g && g.targetId === targetId && g.from === where,
        );
        if (!here.length) return deny("unknown-target", "There is no such thing here.");
        const guard = here.find((g) => "toolId" in g && g.toolId === toolId);
        if (!guard || use !== "open")
          return deny(
            "target-unsupported",
            `${The(targetId)} does not answer to that use of ${the(toolId)}.`,
          );
        return {
          action: { kind: "use", toolId, targetId, use },
          event: { kind: "use", targetId, use },
          key: `use:${toolId}:${targetId}`,
          refused: (reason) => deny("target-unsupported", reason),
        };
      }
      case "light": {
        const { target } = input;
        if (!holds(s, actor, target)) return deny("not-held", "You are not carrying that object.");
        if (target !== lightId) return deny("unusable", "That does not light.");
        if (s.lit) return deny("light-unchanged", `${The(target)} is already lit.`);
        return {
          action: { kind: "light", target },
          event: { kind: "sensed", sense: "light" },
          key: "light",
          refused: (reason) => deny("unusable", reason),
        };
      }
      case "listen":
        return {
          action: { kind: "listen" },
          event: { kind: "sensed", sense: "listen" },
          key: "listen",
        };
      case "wait":
        return {
          action: { kind: "wait" },
          event: { kind: "waited" },
          key: "wait",
        };
      case "say":
        return {
          action: { kind: "say", text: input.text },
          event: { kind: "said" },
          key: "wait",
          said: input.text,
        };
      case "talk": {
        const { characterId, topic } = input;
        if (!characters.some(({ id }) => id === characterId))
          return deny("unknown-character", "No one here answers to that name.");
        if (roomOf(s, characterId) !== where)
          return deny("not-present", `${The(characterId)} is not here.`);
        const character = speakers.get(characterId);
        if (character) {
          if (
            topic !== undefined &&
            (typeof topic !== "string" || topic.length > CHARACTER_TEXT_LIMIT)
          )
            return deny("invalid-action", `A topic is at most ${CHARACTER_TEXT_LIMIT} characters.`);
          return {
            action: { kind: "talk", characterId, ...(topic === undefined ? {} : { topic }) },
            event: { kind: "talked", characterId },
            key: "wait",
            character,
          };
        }
        return {
          action: { kind: "talk", characterId, ...(topic === undefined ? {} : { topic }) },
          event: { kind: "talked", characterId },
          key: characterId === hermit.actorId ? "talk" : "corner",
        };
      }
      case "give": {
        const { objectId, characterId } = input;
        if (!characters.some(({ id }) => id === characterId))
          return deny("unknown-character", "No one here answers to that name.");
        if (!holds(s, actor, objectId))
          return deny("not-held", "You are not carrying that object.");
        if (roomOf(s, characterId) !== where)
          return deny("not-present", `${The(characterId)} is not here.`);
        if (characterId !== hermit.actorId || objectId !== hermit.forkId)
          return deny("declined", `${The(characterId)} does not take ${the(objectId)}.`);
        return {
          action: { kind: "give", objectId, characterId },
          event: { kind: "gave", objectId, characterId },
          key: `return:${objectId}`,
        };
      }
      case "recall": {
        const { objectId } = input;
        const loc = index.has(objectId) ? s.locations[index.get(objectId)!] : undefined;
        const callable = typeof loc === "object" && "holder" in loc && loc.holder !== actor;
        if (!callable && !s.left?.includes(objectId))
          return deny("unknown-target", "No one else is carrying that.");
        if (where !== home) return policyDenied("You can call things back only from home.");
        return {
          action: { kind: "recall", objectId },
          event: { kind: "recalled", objectId },
          key: `recall:${objectId}`,
        };
      }
      case "extinguish": {
        const { target } = input;
        if (!holds(s, actor, target)) return deny("not-held", "You are not carrying that object.");
        if (target !== lightId) return deny("unusable", "That does not light.");
        if (!s.lit) return deny("light-unchanged", `${The(target)} is not lit.`);
        return {
          action: { kind: "extinguish", target },
          event: { kind: "sensed", sense: "extinguish" },
          key: "extinguish",
          refused: (reason) => deny("unusable", reason),
        };
      }
      case "pour": {
        const { objectId, into } = input;
        const act = { objectId, ...(into !== undefined && { into }) };
        return planElement(
          s,
          actor,
          { kind: "pour", ...act },
          { action: { kind: "pour", ...act }, event: { kind: "poured", ...act } },
        );
      }
      case "hold": {
        // Asking a person to hold a thing is the ordinary game's, as are two together.
        if (!("targetId" in input)) return policyDenied("This cave does not allow that.");
        const { objectId, targetId } = input;
        const act = { kind: "hold", objectId, targetId } as const;
        return planElement(s, actor, act, {
          action: act,
          event: { kind: "held", objectId, targetId },
        });
      }
      case "restore": {
        const wanted = normalize(input.objectId);
        const burned = policy.entities.filter(({ id }) => s.elements?.things[id]?.ash);
        const objectId =
          burned.find(({ id }) => id === input.objectId)?.id ??
          burned.find((entity) => normalize(entity.name) === wanted)?.id ??
          input.objectId;
        return planElement(
          s,
          actor,
          { kind: "restore", objectId },
          {
            action: { kind: "restore", objectId: input.objectId },
            event: { kind: "restored", objectId },
          },
          over,
        );
      }
      case "put":
      case "touch":
      case "refill":
      case "whisper":
      // Two together are the ordinary game's; a cave plays by its own rules.
      case "lift":
      case "leg-up":
      case "steady":
      case "accept":
      case "decline":
      case "let-go":
        return policyDenied("This cave does not allow that.");
      case "referee":
        return deny("referee-off", "The referee is off for this game.");
      default:
        return policyDenied("This cave does not allow that.");
    }
  }

  function perceive(
    before: CaveState,
    after: CaveState,
    events: CaveEvents,
    actor: string,
    speaker: PrivateGamePerson,
    said?: string,
  ) {
    const here = place(after, actor);
    const seen: PrivateGameFeedPerception[] = [];
    if (said !== undefined) seen.push({ kind: "speech", speaker, text: said });
    for (const event of events) {
      // A character's words and deeds reach every visitor in its place.
      if (event.kind === "speech") {
        if (roomOf(after, hermit.actorId) === here)
          seen.push({ kind: "speech", speaker: person(hermit.actorId), text: event.message });
      } else if (event.kind === "corner" && event.place === here)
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
          text: `${collector} takes ${the(event.itemId)} and leaves ${the(event.trinketId)}.`,
        });
    }
    // A fire's light, smoke and sound reach the viewer as they begin.
    for (const cue of cave.cues(before, after, actor)) seen.push({ kind: "fire", ...cue });
    return seen;
  }

  /** The player's and the operator's reasons for one turn of `actor`'s, from `before` to `after`. */
  function reasonsFor(
    record: Pick<CaveRecord, "events" | "decisions">,
    actor: string,
    before: CaveState,
    after: CaveState,
  ) {
    const scope: PlayerScope = {
      actor,
      here: place(after, actor),
      collectorWas: tinker.route[before.phase]!,
      collector,
      hermit: The(hermit.actorId),
      thing: the,
    };
    return { player: tell(record, scope), operator: explain(record) };
  }

  /**
   * A solo turn's own words from the cave: what the action did (`You deposit the singing stone.`),
   * or for `listen` its guidance. Talk and give answer in `speech`, and `say` in the player's words.
   */
  const told = (planned: Plan, message: string) =>
    message && !["talk", "give", "say"].includes(planned.action.kind) ? { sounds: [message] } : {};

  const spoken = (perceptions: readonly PrivateGameFeedPerception[]) =>
    perceptions.flatMap((p) => (p.kind === "speech" ? [{ speaker: p.speaker, text: p.text }] : []));

  /** Ask `choose` for each choice a command meets in `s`. A failed call falls back. */
  async function choices(
    steps: Generator<LiveDecisionPoint, CaveTurn, string>,
    choose: (point: LiveDecisionPoint) => Promise<string | null>,
  ) {
    const decisions: LiveDecisionRecord[] = [];
    let step = steps.next();
    while (!step.done) {
      let answer: string | null;
      try {
        answer = await choose(structuredClone(step.value));
      } catch {
        answer = null;
      }
      const record = resolveLiveDecision(step.value, answer ?? null);
      decisions.push(record);
      step = steps.next(record.choice);
    }
    return decisions;
  }

  /** What a character perceived of the visitors' acts in its own place, in `table`'s active turns. */
  function perceivedBy(table: Table, characterId: string) {
    const lines: string[] = [];
    for (const turn of table.turns) {
      const entry = table.journal[turn.action - 1];
      if (!turn.act || entry?.kind !== "action") continue;
      const { actor, before, after } = turn.act;
      const room = roomOf(before, characterId);
      const was = place(before, actor) === room;
      const is = place(after, actor) === room;
      if (!was && !is) continue;
      const who = litIn(before, room) || litIn(after, room) ? table.persons.get(actor)! : null;
      lines.push(`${who ? who.name : "Someone"} ${deed(entry, characterId, was, is)}.`);
    }
    return lines;
  }

  /** An act as a character in the same place tells it, in the pack's names. */
  function deed(
    { action, event }: Pick<ActionEntry, "action" | "event">,
    characterId: string,
    was: boolean,
    is: boolean,
  ) {
    if (was && !is) return "left";
    if (is && !was) return "arrived";
    const to = (id: string) => (id === characterId ? "you" : the(id));
    switch (action.kind) {
      case "pickup":
        return `took ${the(action.objectId)}`;
      case "drop":
        return `set down ${the(action.objectId)}`;
      case "deposit":
        return `deposited ${the(action.objectId)}`;
      case "use":
        return `opened ${the(action.targetId)} with ${the(action.toolId)}`;
      case "light":
        return `lit ${the(action.target)}`;
      case "extinguish":
        return `put out ${the(action.target)}`;
      case "say":
        return `said "${action.text}"`;
      case "talk":
        return `spoke to ${to(action.characterId)}`;
      case "give":
        return `gave ${the(action.objectId)} to ${to(action.characterId)}`;
      case "recall":
        return `called back ${the(action.objectId)}`;
      case "pour":
        return `poured out ${the(action.objectId)}${action.into === undefined ? "" : ` over ${the(action.into)}`}`;
      case "hold":
        return "targetId" in action
          ? `held ${the(action.objectId)} to ${the(action.targetId)}`
          : "waited";
      case "restore":
        return `put back ${the(event.kind === "restored" ? event.objectId : action.objectId)}`;
      case "listen":
        return "listened";
      default:
        return "waited";
    }
  }

  /** Whether `room` is lit in `s`: never dark, or the burning lantern is carried there. */
  function litIn(s: CaveState, room: string) {
    if (!rooms.get(room)!.dark) return true;
    const loc = s.locations[index.get(lightId)!];
    return s.lit && typeof loc === "object" && "holder" in loc && place(s, loc.holder) === room;
  }

  function rowsOf({ locations, ...rest }: CaveState): GameRow[] {
    return trackedRows(
      rest,
      locations.map((at, slot) => [items[slot]!.id, at] as const),
    );
  }

  /** Seat the starter of a new game at home. */
  function open({ gameId, guestId, name }: Guest & { readonly name?: string }): Table {
    decodeOpaqueId(gameId, "GameId");
    const table: Table = {
      gameId,
      turns: [{ state: cave.initial(), action: 0, earned: [] }],
      journal: [{ kind: "started", gameId, guestId, ...(name !== undefined && { name }) }],
      members: [],
      persons: new Map(),
      reasons: new Map(),
      places: new Map(),
      shared: false,
    };
    seat(table, guestId, name);
    greet(table, guestId, 1);
    table.began = rowsOf(cave.initial());
    return table;
  }

  /** A fire already burning reaches a visitor as they come, from the journal entry `cause`. */
  function greet(table: Table, guestId: string, cause: number) {
    const mine = table.shared ? { for: guestId } : {};
    for (const cue of cave.cues(undefined, table.turns.at(-1)!.state, guestId))
      table.journal.push({
        kind: "perception",
        cause,
        ...mine,
        perception: { kind: "fire", ...cue },
      });
    stamp(table, cause);
  }

  /** Give the visitor `guestId` a seat; they stand at home with nothing carried. */
  function seat(table: Table, guestId: string, name: string | undefined) {
    decodeOpaqueId(guestId, "WorldPersonaId");
    const person = personOf({
      ...(name !== undefined && { name }),
      ordinal: ordinalOf(table.journal, guestId),
    });
    table.persons.set(guestId, person);
    const member: Member = {
      guestId,
      ...(name !== undefined && { name }),
      person,
      session: undefined as never,
    };
    member.session = session(table, member);
    table.members.push(member);
    stamp(table, table.journal.length);
    return member;
  }

  /** Record, from journal position `from` on, the room each new entry's visitor stands in. */
  function stamp(table: Table, from: number, at?: string) {
    for (let position = from; position <= table.journal.length; position++) {
      const owner = ownerAt(table, position);
      const s = table.turns.at(-1)!.state;
      table.places.set(position, at ?? rooms.get(place(s, owner))!.name);
    }
  }

  /** Whose the journal entry at `position` is. */
  function ownerAt(table: Table, position: number) {
    const entry = table.journal[position - 1]!;
    const first = table.journal[0];
    const starter = first?.kind === "started" ? first.guestId : "";
    switch (entry.kind) {
      case "joined":
      case "left":
        return entry.guestId;
      case "action":
      case "point":
        return entry.by ?? starter;
      case "perception":
      case "won":
        return entry.for ?? starter;
      default:
        return starter;
    }
  }

  /** The visitor `guestId` joins: from now on every act names who did it. */
  function enter(table: Table, guestId: string, name: string | undefined) {
    if (table.persons.has(guestId)) throw new Error("Guest already in this game");
    decodeOpaqueId(guestId, "WorldPersonaId");
    if (!table.shared) {
      table.shared = true;
      const starter = table.members[0]!.guestId;
      table.journal.forEach((entry, position) => {
        if ((entry.kind === "action" || entry.kind === "point") && entry.by === undefined)
          table.journal[position] = { ...entry, by: starter };
      });
    }
    const position = table.journal.push({
      kind: "joined",
      guestId,
      ...(name !== undefined && { name }),
    });
    const member = seat(table, guestId, name);
    const s = table.turns.at(-1)!.state;
    for (const other of table.members)
      if (other !== member && place(s, other.guestId) === home)
        table.journal.push({
          kind: "perception",
          cause: position,
          for: other.guestId,
          perception: { kind: "arrived", person: member.person },
        });
    greet(table, guestId, position);
    return member;
  }

  /** The present visitor `guestId` leaves, or is removed by `by`: what they held lies where they stood. */
  function depart(table: Table, guestId: string, by?: string) {
    const seatAt = table.members.findIndex((member) => member.guestId === guestId);
    const [member] = table.members.splice(seatAt, 1);
    const top = table.turns.pop()!;
    const s = top.state;
    const where = place(s, guestId);
    const lantern = s.locations[index.get(lightId)!];
    // What they held can be called back from home, so a leaver never takes the win with them.
    const held = items.filter(({ id }) => holds(s, guestId, id)).map(({ id }) => id);
    const left = [...(s.left ?? []), ...held];
    const state: CaveState = {
      ...s,
      visitors: s.visitors.filter((visitor) => visitor.actor !== guestId),
      locations: s.locations.map((loc) =>
        typeof loc === "object" && "holder" in loc && loc.holder === guestId
          ? { room: where }
          : loc,
      ),
      lit:
        s.lit &&
        !(typeof lantern === "object" && "holder" in lantern && lantern.holder === guestId),
      ...(left.length && { left }),
    };
    table.turns.push({ ...top, state });
    const position = table.journal.push({ kind: "left", guestId, ...(by !== undefined && { by }) });
    stamp(table, position, rooms.get(where)!.name);
    for (const other of table.members)
      if (place(state, other.guestId) === where) {
        table.journal.push({
          kind: "perception",
          cause: position,
          for: other.guestId,
          perception: { kind: "left", person: member!.person },
        });
        stamp(table, table.journal.length);
      }
    member!.departed = { at: where, state };
  }

  function session(table: Table, member: Member): CaveMemberSession {
    const { gameId, turns, journal, members, reasons } = table;
    const { guestId: actor } = member;
    const current = () => turns[turns.length - 1]!;
    const together = () => table.shared;
    const starter = () => (journal[0]?.kind === "started" ? journal[0].guestId : actor);
    const gone = () => refusals.left;
    const own = () => ownJournal(journal, actor);

    function read(refusal?: Refusal, extra?: Partial<GameAnswer>): GameAnswer {
      const { state, earned } = current();
      // A visitor who left sees the game as they stood when they left.
      const departed = member.departed;
      const s = departed
        ? {
            ...departed.state,
            visitors: [...departed.state.visitors, { actor, place: departed.at }],
          }
        : state;
      const where = place(s, actor);
      return clonePlain({
        gameId,
        guestId: actor,
        turn: turns.filter((turn) => turn.act?.actor === actor).length,
        score: earned.length,
        maximumScore: treasures.length,
        outcome: s.won ? "won" : "playing",
        ...scene(s, actor),
        people: [
          ...present(s, where),
          ...(departed
            ? []
            : members
                .filter((other) => other !== member && place(s, other.guestId) === where)
                .map((other) => other.person)),
        ],
        ...extra,
        ...(refusal ? { refusal: { code: refusal.code, reason: refusal.reason } } : {}),
      });
    }

    const outOfTurns = () => turns.length > SCENARIO_LIMITS.steps;
    /** Whether the cave takes no more moves: it is won, or its turns ran out. */
    const over = () => current().state.won || outOfTurns();
    function blocked(s: CaveState, input: GameAction) {
      if (member.departed) return gone();
      // A game someone joined has no undo, so what burned can be put back even once it is over.
      if (together() && input.kind === "restore") return undefined;
      if (s.won) return deny("won", "All treasures are home.");
      if (outOfTurns())
        return deny(
          "turn-limit",
          together()
            ? "The game is over: it reached its turn limit."
            : "Undo or start over to continue.",
        );
      return undefined;
    }

    /** The cave's plan for `input` now, or why it refuses before any character is asked. */
    function prepare(input: GameAction, s: CaveState): Plan | Refusal {
      const stop = blocked(s, input);
      if (stop) return stop;
      if (input.kind === "recall" && !together())
        return policyDenied("Calling things back needs another visitor in the game.");
      return plan(input, s, actor, over());
    }

    function act(
      input: GameAction,
      live?: readonly LiveDecisionRecord[],
      rebind = false,
    ): GameAnswer {
      const before = current();
      const planned = prepare(input, before.state);
      if ("code" in planned) return read(planned);
      if (planned.character) {
        if (live?.length) throw new Error("Unused live decision");
        return talkTo(planned, planned.character, input, before);
      }
      const { result, decisions } = run(
        cave.typedSteps(before.state, planned.key, actor, member.person.name, over()),
        (point, i) => {
          if (!live) return resolveLiveDecision(point, undefined);
          const saved = live[i];
          if (!saved) throw new Error("Missing live decision");
          return rebind ? rebindLiveDecision(point, saved) : replayLiveDecision(point, saved);
        },
      );
      if (live && decisions.length !== live.length) throw new Error("Unused live decision");
      if (!result.ok) return read((planned.refused ?? policyDenied)(result.reason));
      const recorded = live && decisions.length ? decisions : undefined;
      // Fixed choices explain themselves as well as recorded ones.
      const given = reasonsFor(
        { events: result.events, decisions },
        actor,
        before.state,
        result.state,
      );
      const by = together() ? { by: actor } : {};
      const cause = journal.push({
        kind: "action",
        ...by,
        action: planned.action,
        event: planned.event,
        ...(result.matter ? { matter: result.matter } : {}),
        ...(recorded ? { decisions: recorded } : {}),
      });
      const perceptions = perceive(
        before.state,
        result.state,
        result.events,
        actor,
        { id: actor, name: "you", kind: "visitor" },
        planned.said,
      );
      const mine = together() ? { for: actor } : {};
      for (const perception of perceptions)
        journal.push({ kind: "perception", cause, ...mine, perception });
      // Every other visitor perceives what happened in their own place.
      for (const other of members) {
        if (other === member) continue;
        for (const perception of witnessed(
          before.state,
          result.state,
          result.events,
          other,
          planned,
        ))
          journal.push({ kind: "perception", cause, for: other.guestId, perception });
      }
      const earned = [...before.earned];
      for (const event of result.events)
        if (event.kind === "deposit" && event.actor === actor) {
          journal.push({ kind: "point", id: event.itemId, cause, ...by });
          earned.push({
            id: event.itemId,
            cause,
            event: { kind: "drop", objectId: event.itemId },
            ...by,
          });
        }
      if (result.state.won && !before.state.won && together())
        for (const other of members)
          journal.push({
            kind: "won",
            cause,
            for: other.guestId,
            text: other === member ? "You won the game." : `${member.person.name} won the game.`,
          });
      turns.push({
        state: result.state,
        action: cause,
        earned,
        act: { actor, before: before.state, after: result.state },
      });
      reasons.set(cause, given);
      stamp(table, cause);
      const speech = spoken(perceptions);
      return read(undefined, {
        ...(speech.length ? { speech } : {}),
        ...told(planned, result.message),
        ...(given.player.length ? { explanations: given.player } : {}),
      });
    }

    /** What the visitor `other` perceives of this visitor's turn, in their own place. */
    function witnessed(
      before: CaveState,
      after: CaveState,
      events: CaveEvents,
      other: Member,
      planned: Plan,
    ): PrivateGameFeedPerception[] {
      const viewer = other.guestId;
      const there = place(after, viewer);
      const was = place(before, actor) === there;
      const is = place(after, actor) === there;
      const seen = perceive(
        before,
        after,
        events,
        viewer,
        member.person,
        is ? planned.said : undefined,
      );
      if (was !== is) seen.push({ kind: is ? "arrived" : "left", person: member.person });
      else if (was && litIn(after, there) && planned.said === undefined) {
        const text = deed(planned, "", true, true);
        if (planned.action.kind !== "wait" && planned.action.kind !== "talk")
          seen.push({ kind: "act", person: member.person, text: `${member.person.name} ${text}.` });
      }
      return seen;
    }

    async function decide(input: GameAction, choose: CaveChooser) {
      const { state: s } = current();
      const planned = prepare(input, s);
      if ("code" in planned || planned.character) return [];
      return choices(cave.typedSteps(s, planned.key, actor, member.person.name, over()), (point) =>
        choose(point, {
          visitor: member.person.name,
          perceived: perceivedBy(table, point.actorId),
        }),
      );
    }

    /**
     * A talk to one of the pack's characters: the cave stands still, and the reply is the
     * caller's answer resolved as an ordinary game resolves it, or the journaled one on replay.
     */
    function talkTo(
      planned: Plan,
      character: PrivateGameCharacter,
      input: GameAction,
      before: Turn,
    ) {
      const asked = input as Extract<GameAction, { kind: "talk" }>;
      const reply =
        asked.reply === undefined
          ? characterReply(character, asked.answer)
          : journaledReply(asked.reply);
      if (!reply) return read(deny("invalid-action", "That reply is not a character's answer."));
      const by = together() ? { by: actor } : {};
      const cause = journal.push({
        kind: "action",
        ...by,
        action: { ...(planned.action as typeof asked), reply },
        event: planned.event,
      });
      const speaker = person(character.id);
      const perception: PrivateGamePerception = { kind: "speech", speaker, text: reply.text };
      const mine = together() ? { for: actor } : {};
      journal.push({ kind: "perception", cause, ...mine, perception });
      // Every other visitor in the character's place hears it too.
      for (const other of members)
        if (other !== member && place(before.state, other.guestId) === character.placeId)
          journal.push({ kind: "perception", cause, for: other.guestId, perception });
      const { state, earned } = before;
      turns.push({ state, action: cause, earned, act: { actor, before: state, after: state } });
      reasons.set(cause, { player: [], operator: [] });
      stamp(table, cause);
      return read(undefined, { speech: [{ speaker, text: reply.text }] });
    }
    /**
     * What `character` perceived of the visitors' active turns, oldest first: each that began or
     * ended in its room, seen where the room is daylit or a lantern burned there, else heard.
     * Things are named only as the cave reads them, and visitors only once someone has joined.
     */
    function memories(character: PrivateGameCharacter) {
      const where = character.placeId;
      const names = together() ? rememberedNames(journal) : [];
      const lines = turns.flatMap((turn) => {
        const entry = journal[turn.action - 1];
        if (entry?.kind !== "action" || !turn.act) return [];
        const { actor: visitor, before, after } = turn.act;
        const from = place(before, visitor);
        if (from !== where && place(after, visitor) !== where) return [];
        const sight = litIn(from === where ? before : after, where);
        const { action } = entry;
        const answered =
          action.kind === "talk" && !action.reply
            ? caveAnswer(turn.action, visitor, action.characterId)
            : undefined;
        const recipient =
          action.kind === "give"
            ? action.characterId === character.id
              ? "me"
              : the(action.characterId)
            : undefined;
        // Only the lantern lights in a cave, so a light or a put-out names it.
        return remembered(
          entry,
          character,
          sight,
          (id) => the(id ?? lightId),
          action.kind === "use" ? action.toolId : undefined,
          names[ordinalOf(journal, visitor) - 1],
          recipient,
          answered,
        );
      });
      return lines.slice(-CHARACTER_MEMORY_LINES);
    }
    /**
     * What the cave's own character said or did in answer to the talk at `cause`: the hermit's
     * speech, or the tinker's response when cornered, the first act the turn records of him.
     */
    function caveAnswer(cause: number, visitor: string, characterId: string) {
      const told = journal.filter(
        (line): line is Extract<GameEvent, { kind: "perception" }> =>
          line.kind === "perception" &&
          line.cause === cause &&
          (line.for === undefined || line.for === visitor),
      );
      const said = told.flatMap(({ perception: p }) =>
        p.kind === "speech" && p.speaker.id === characterId ? [p.text] : [],
      );
      if (said.length) return said.join(" ");
      const acted = told.find(
        ({ perception: p }) => p.kind === "act" && p.person.id === characterId,
      );
      return acted?.perception.kind === "act" ? acted.perception.text : undefined;
    }
    function characterTalk(input: { readonly characterId: string; readonly topic?: string }) {
      const { characterId, topic } = input;
      const { state: s } = current();
      const talk = { kind: "talk", characterId, ...(topic !== undefined && { topic }) } as const;
      const planned = prepare(talk, s);
      if ("code" in planned)
        return { ok: false, refusal: { code: planned.code, reason: planned.reason } } as const;
      const { character } = planned;
      if (!character)
        return {
          ok: false,
          refusal: {
            code: "policy-denied",
            reason: "This game's characters answer by its own rules.",
          },
        } as const;
      const request: CharacterTalkRequest = {
        characterId,
        name: person(characterId).name,
        persona: character.persona,
        speech: character.speech,
        knew: [...(character.knew ?? [])],
        memories: memories(character),
        question: topic ?? "",
        ...(together() && { visitors: rememberedNames(journal) }),
      };
      return clonePlain({ ok: true, request } as const);
    }
    function undo() {
      if (member.departed) return read(gone());
      if (together()) return read(refusals.shared);
      const removed = turns.length > 1 ? turns.pop() : undefined;
      journal.push({ kind: "undo", action: removed?.action ?? null });
      stamp(table, journal.length);
      return read();
    }
    function startOver() {
      if (member.departed) return read(gone());
      if (together()) return read(refusals.shared);
      turns.length = 1;
      const cause = journal.push({ kind: "start-over" });
      greet(table, actor, cause);
      return read();
    }
    /** Whether the cave would accept `input` now, its characters choosing their fallbacks. */
    function accepts(input: GameAction) {
      const { state: s } = current();
      const planned = prepare(input, s);
      if ("code" in planned) return false;
      if (planned.character) return true;
      return run(cave.typedSteps(s, planned.key, actor, member.person.name, over()), (point) =>
        resolveLiveDecision(point, undefined),
      ).result.ok;
    }
    const sessionOf = (guestId: string) =>
      members.find((other) => other.guestId === guestId)?.session;
    return {
      read: () => read(),
      act,
      accepts,
      refereeView: () =>
        member.departed ? { refusal: gone() } : refereeView(current().state, actor),
      refereeElements: () => refereeElements(current().state, actor, over()),
      decide,
      characterTalk,
      explanations: (position: number, view: ReasonView = "player") => {
        const shared = own().entries[position - 1];
        if (shared?.entry.kind !== "action") return undefined;
        const lines = reasons.get(shared.shared)?.[view];
        return lines?.length ? lines : undefined;
      },
      undo,
      startOver,
      why: () => {
        const { at } = own();
        return clonePlain(
          current()
            .earned.filter((point) => (point.by ?? starter()) === actor)
            .map((point) => ({ ...point, cause: at(point.cause)! })),
        );
      },
      hint: () => ({ refusal: { code: "hints-off", reason: "This cave offers no hints." } }),
      hintCosts: () => [],
      // The visitor's own entries and positions; `snapshot().journal` keeps the whole record.
      history: () =>
        own().entries.map(({ shared, entry }) => ({
          entry: clonePlain(entry),
          place: table.places.get(shared),
        })),
      whySounds: () => [],
      snapshot: () => clonePlain({ ...read(), journal }),
      gameRows: () => trackedSince(table.began!, rowsOf(current().state)),
      visitors: () =>
        members.map((other) => ({
          guestId: other.guestId,
          ...(other.name !== undefined && { name: other.name }),
        })),
      visitor: sessionOf,
      leave() {
        if (member.departed) return read(gone());
        if (members.length <= 1) return read(refusals.lastVisitor);
        depart(table, actor);
        return read();
      },
      remove(other: string) {
        if (member.departed) return read(gone());
        if (members[0] !== member) return read(refusals.notStarter);
        if (other === actor || !sessionOf(other)) return read(refusals.unknownVisitor);
        depart(table, other, actor);
        return read();
      },
      perceptions: (after = 0) =>
        clonePlain(
          own().entries.flatMap(({ position, entry }): PrivateGameFeedEntry[] => {
            if (position <= after) return [];
            if (entry.kind === "perception")
              return [{ position, cause: entry.cause, perception: entry.perception }];
            if (entry.kind === "won")
              return [
                { position, cause: entry.cause, perception: { kind: "won", text: entry.text } },
              ];
            return [];
          }),
        ),
      standing: () => {
        const active = turns.length - 1;
        return {
          turns: active,
          finished: current().state.won || active >= SCENARIO_LIMITS.steps,
        };
      },
      enter: (guestId: string, name?: string) => enter(table, guestId, name).session,
    };
  }

  /** Rebuild a game from its whole journal: every visitor's seat, act and departure. */
  function restore(
    history: readonly GameEvent[],
    admission: (members: readonly GameVisitor[], finished: boolean, name?: string) => boolean,
  ) {
    const start = history[0];
    if (start?.kind !== "started") throw new Error("Missing game start");
    const table = open(start);
    const by = (guestId: string | undefined) => {
      const member = table.members.find((m) => m.guestId === (guestId ?? start.guestId));
      if (!member) throw new Error("Inconsistent game journal");
      return member.session;
    };
    const lead = () => table.members[0]!.session;
    for (const entry of history.slice(1)) {
      switch (entry.kind) {
        case "joined": {
          const leader = lead();
          if (!admission(leader.visitors(), leader.standing().finished, entry.name))
            throw new Error("Inconsistent game journal");
          enter(table, entry.guestId, entry.name);
          break;
        }
        case "action":
          by(entry.by).act(entry.action, entry.decisions);
          break;
        case "left": {
          const { members } = table;
          if (
            members.length <= 1 ||
            !members.some((member) => member.guestId === entry.guestId) ||
            (entry.by !== undefined &&
              (entry.by === entry.guestId || members[0]!.guestId !== entry.by))
          )
            throw new Error("Inconsistent game journal");
          depart(table, entry.guestId, entry.by);
          break;
        }
        case "undo":
          lead().undo();
          break;
        case "start-over":
          lead().startOver();
          break;
      }
    }
    if (!bytesEqual(canonicalBytes(history), canonicalBytes(table.journal)))
      throw new Error("Inconsistent game journal");
    table.began = rowsOf(table.turns.at(-1)!.state);
    return table.members[0]!.session;
  }

  return {
    start: (guest: Guest, name?: string) =>
      open({ ...guest, ...(name !== undefined && { name }) }).members[0]!.session,
    restore,
  };
}

/** One position of a cave game, with the visitor whose accepted action made it. */
interface Turn {
  readonly state: CaveState;
  readonly action: number;
  readonly earned: readonly EarnedPoint[];
  /** Who acted, from what to what: a later departure changes `state`, never this. */
  readonly act?: { readonly actor: string; readonly before: CaveState; readonly after: CaveState };
}

interface Member extends GameVisitor {
  readonly person: PrivateGamePerson;
  session: CaveMemberSession;
  /** Once gone: the room they stood in and the game as they left it. */
  departed?: { readonly at: string; readonly state: CaveState };
}

/** What a cave game's visitors share: its turns, its journal and its seats. */
interface Table {
  readonly gameId: string;
  readonly turns: Turn[];
  readonly journal: GameEvent[];
  /** The visitors still present, in join order; the first leads the game. */
  readonly members: Member[];
  /** Everyone who ever sat in the game, as the others perceived them. */
  readonly persons: Map<string, PrivateGamePerson>;
  /** Each accepted action's reasons, by its journal position. */
  readonly reasons: Map<number, Reasons>;
  /** The room each journal entry's visitor stood in, by position. */
  readonly places: Map<number, string>;
  /** The game's rows as its host's session began. */
  began?: readonly GameRow[];
  /** Someone has joined, so the game stays shared after others leave. */
  shared: boolean;
}

/** One visitor's session of a cave game, with the seats a shared game needs. */
export interface CaveMemberSession extends PrivateGameSession {
  visitors(): GameVisitor[];
  visitor(guestId: string): CaveMemberSession | undefined;
  leave(): GameAnswer;
  remove(guestId: string): GameAnswer;
  perceptions(after?: number): PrivateGameFeedEntry[];
  standing(): GameStanding;
  /** Seat a new visitor at home; the caller has checked that they may join. */
  enter(guestId: string, name?: string): CaveMemberSession;
}

type CaveEvents = Extract<CaveTurn, { ok: true }>["events"];

type ReasonView = "player" | "operator";
type Reasons = Readonly<Record<ReasonView, readonly string[]>>;
