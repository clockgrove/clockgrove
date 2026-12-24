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
  caveGames,
  explain,
  type PlayerScope,
  tell,
} from "./cave-session.js";
import { type PlayedAct, playedKey } from "./played-elements.js";
import type {
  EarnedPoint,
  GameAction,
  GameAnswer,
  GameEvent,
  Guest,
  PrivateGameDefinition,
  PrivateGameFeedPerception,
  PrivateGameLight,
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
  /** The shared board's recorded command text. */
  readonly command: string;
  /** The typed move a solo game takes, by its ids: no name is ever matched. */
  readonly key: string;
  readonly refused?: (reason: string) => Refusal;
  readonly said?: string;
  /** A talk to one of the pack's own characters, answered outside the cave's rules. */
  readonly character?: PrivateGameCharacter;
}

const deny = (code: string, reason: string): Refusal => ({ code, reason });
const policyDenied = (reason: string) => deny("policy-denied", reason);

const boardChanged = "The board changed.";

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

/** Play a `game.cave` pack through the private game session interface, and its shared board. */
export function caveSessions(definition: PrivateGameDefinition, home: SpaceId) {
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
  const name = (id: string) => entities.get(id)!.name;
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
  /** Another member of a shared board, as a viewer perceives them. */
  const visitorPerson = (id: string): PrivateGamePerson => ({
    id,
    name: "another visitor",
    kind: "visitor",
  });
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
  ): Plan | Refusal {
    const key = playedKey(act);
    return cave.elementRefusal(s, actor, act) ?? { action, event, command: key, key };
  }

  function plan(input: GameAction, s: CaveState, actor: string): Plan | Refusal {
    const where = place(s, actor);
    const room = rooms.get(where)!;
    switch (input.kind) {
      case "move": {
        const exit = room.exits.find((e) => e.name === input.exit);
        if (!exit) return deny("no-exit", "There is no such exit here.");
        return {
          action: { kind: "move", exit: input.exit },
          event: { kind: "moved", spaceId: exit.to },
          command: `go ${exit.name}`,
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
          command: `take ${name(objectId)}`,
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
          command: `drop ${name(objectId)}`,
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
          command: `deposit ${name(objectId)}`,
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
          command: `use ${name(toolId)} on ${name(targetId)}`,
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
          command: "light",
          key: "light",
          refused: (reason) => deny("unusable", reason),
        };
      }
      case "listen":
        return {
          action: { kind: "listen" },
          event: { kind: "sensed", sense: "listen" },
          command: "listen",
          key: "listen",
        };
      case "wait":
        return {
          action: { kind: "wait" },
          event: { kind: "waited" },
          command: "wait",
          key: "wait",
        };
      case "say":
        return {
          action: { kind: "say", text: input.text },
          event: { kind: "said" },
          command: "wait",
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
            command: "wait",
            key: "wait",
            character,
          };
        }
        return {
          action: { kind: "talk", characterId, ...(topic === undefined ? {} : { topic }) },
          event: { kind: "talked", characterId },
          command:
            characterId === hermit.actorId ? "talk" : `corner ${normalize(name(tinker.actorId))}`,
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
          command: `return ${name(objectId)}`,
          key: `return:${objectId}`,
        };
      }
      case "recall": {
        const { objectId } = input;
        const loc = index.has(objectId) ? s.locations[index.get(objectId)!] : undefined;
        if (typeof loc !== "object" || !("holder" in loc) || loc.holder === actor)
          return deny("unknown-target", "No one else is carrying that.");
        if (where !== home) return policyDenied("You can call things back only from home.");
        return {
          action: { kind: "recall", objectId },
          event: { kind: "recalled", objectId },
          command: `recall ${name(objectId)}`,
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
          command: "extinguish",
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
          text: `${collector} takes ${the(event.itemId)} and leaves ${the(event.trinketId)}.`,
        });
    }
    // A fire's light, smoke and sound reach the viewer as they begin.
    for (const cue of cave.cues(before, after, actor)) seen.push({ kind: "fire", ...cue });
    return seen;
  }

  /** The tinker's walk and exchange between two of one viewer's own states, if any. */
  function moves(before: CaveState, after: CaveState): CaveEvents {
    if (before.phase === after.phase) return [];
    const place = tinker.route[after.phase]!;
    const walk = { kind: "walk", actorId: tinker.actorId, place } as const;
    const itemId = after.collected.find((id) => !before.collected.includes(id));
    const trinketId =
      itemId &&
      items.find(({ id }) => {
        const was = before.locations[index.get(id)!];
        return was === "tinker" && loose(after, id, place);
      })?.id;
    return itemId && trinketId
      ? [walk, { kind: "exchange", actorId: tinker.actorId, place, itemId, trinketId } as const]
      : [walk];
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

  /** The cave's own words for a turn the player hears: its listening guidance. */
  const heard = (planned: Plan, message: string) =>
    planned.action.kind === "listen" && message ? { sounds: [message] } : {};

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
    choose: CaveChooser,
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

  function session({ gameId, guestId }: Guest): PrivateGameSession {
    decodeOpaqueId(guestId, "WorldPersonaId");
    decodeOpaqueId(gameId, "GameId");
    const actor = guestId;
    const guest: PrivateGamePerson = { id: guestId, name: "you", kind: "visitor" };
    const turns: Turn[] = [{ state: cave.initial(), action: 0, earned: [] }];
    const journal: GameEvent[] = [{ kind: "started", gameId, guestId }];
    const reasons = new Map<number, Reasons>();
    const current = () => turns[turns.length - 1]!;

    function read(refusal?: Refusal, extra?: Partial<GameAnswer>): GameAnswer {
      const { state: s, earned } = current();
      return clonePlain({
        gameId,
        guestId,
        turn: turns.length - 1,
        score: earned.length,
        maximumScore: treasures.length,
        outcome: s.won ? "won" : "playing",
        ...scene(s, actor),
        ...extra,
        ...(refusal ? { refusal: { code: refusal.code, reason: refusal.reason } } : {}),
      });
    }

    // Keep the room at each journal position, including visits later undone or reset.
    const places = new Map<number, string>();
    function remember(from: number, answer: GameAnswer) {
      if (answer.look.ok)
        for (let p = from; p <= journal.length; p++) places.set(p, answer.look.name);
      return answer;
    }
    /** A fire already burning at the start reaches the player as the game begins. */
    function begin() {
      const cause = journal.length;
      for (const cue of cave.cues(undefined, current().state, actor))
        journal.push({ kind: "perception", cause, perception: { kind: "fire", ...cue } });
      return remember(cause, read());
    }
    begin();

    function blocked(s: CaveState) {
      if (s.won) return deny("won", "All treasures are home.");
      if (turns.length > SCENARIO_LIMITS.steps)
        return deny("turn-limit", "Undo or start over to continue.");
      return undefined;
    }

    function act(
      input: GameAction,
      live?: readonly LiveDecisionRecord[],
      rebind = false,
    ): GameAnswer {
      const before = current();
      const stop = blocked(before.state);
      if (stop) return read(stop);
      const planned = plan(input, before.state, actor);
      if ("code" in planned) return read(planned);
      if (planned.character) {
        if (live?.length) throw new Error("Unused live decision");
        return talkTo(planned, planned.character, input, before);
      }
      const { result, decisions } = run(
        cave.typedSteps(before.state, planned.key, actor),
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
      const explanations = given.player;
      const cause = journal.push({
        kind: "action",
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
        guest,
        planned.said,
      );
      for (const perception of perceptions) journal.push({ kind: "perception", cause, perception });
      const earned = [...before.earned];
      for (const event of result.events)
        if (event.kind === "deposit" && event.actor === actor) {
          journal.push({ kind: "point", id: event.itemId, cause });
          earned.push({ id: event.itemId, cause, event: { kind: "drop", objectId: event.itemId } });
        }
      turns.push({ state: result.state, action: cause, earned });
      reasons.set(cause, given);
      const speech = spoken(perceptions);
      return remember(
        cause,
        read(undefined, {
          ...(speech.length ? { speech } : {}),
          ...told(planned, result.message),
          ...(explanations.length ? { explanations } : {}),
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
      const cause = journal.push({
        kind: "action",
        action: { ...(planned.action as typeof asked), reply },
        event: planned.event,
      });
      const speaker = person(character.id);
      journal.push({
        kind: "perception",
        cause,
        perception: { kind: "speech", speaker, text: reply.text },
      });
      turns.push({ state: before.state, action: cause, earned: before.earned });
      reasons.set(cause, { player: [], operator: [] });
      return remember(cause, read(undefined, { speech: [{ speaker, text: reply.text }] }));
    }
    /**
     * What `character` perceived of the player's active turns, oldest first: each that began or
     * ended in its room, seen where the room is daylit or the player's lantern burned there, else
     * heard. Things are named only as the cave reads them.
     */
    function memories(character: PrivateGameCharacter) {
      const where = character.placeId;
      const dark = rooms.get(where)!.dark;
      const lines = turns.slice(1).flatMap((turn, index) => {
        const entry = journal[turn.action - 1];
        if (entry?.kind !== "action") return [];
        const before = turns[index]!.state;
        const from = place(before, actor);
        if (from !== where && place(turn.state, actor) !== where) return [];
        const then = from === where ? before : turn.state;
        const sight = !dark || (holds(then, actor, lightId) && then.lit);
        const { action } = entry;
        const answered =
          action.kind === "talk" && !action.reply
            ? caveAnswer(turn.action, action.characterId)
            : undefined;
        const recipient =
          action.kind === "give"
            ? action.characterId === character.id
              ? "me"
              : the(action.characterId)
            : undefined;
        // Only the lantern lights in a cave, so a light or a put-out names it.
        return witnessed(
          entry,
          character,
          sight,
          (id) => the(id ?? lightId),
          action.kind === "use" ? action.toolId : undefined,
          undefined,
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
    function caveAnswer(cause: number, characterId: string) {
      const told = journal.filter(
        (line): line is Extract<GameEvent, { kind: "perception" }> =>
          line.kind === "perception" && line.cause === cause,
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
      const planned = blocked(s) ?? plan(talk, s, actor);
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
        name: name(characterId),
        persona: character.persona,
        speech: character.speech,
        knew: [...(character.knew ?? [])],
        memories: memories(character),
        question: topic ?? "",
      };
      return clonePlain({ ok: true, request } as const);
    }
    async function decide(input: GameAction, choose: CaveChooser) {
      const { state: s } = current();
      if (blocked(s)) return [];
      const planned = plan(input, s, actor);
      if ("code" in planned || planned.character) return [];
      return choices(cave.typedSteps(s, planned.key, actor), choose);
    }
    function undo() {
      const removed = turns.length > 1 ? turns.pop() : undefined;
      journal.push({ kind: "undo", action: removed?.action ?? null });
      return remember(journal.length, read());
    }
    function startOver() {
      turns.length = 1;
      journal.push({ kind: "start-over" });
      return begin();
    }
    /** Whether the cave would accept `input` now, its characters choosing their fallbacks. */
    function accepts(input: GameAction) {
      const { state: s } = current();
      if (blocked(s)) return false;
      const planned = plan(input, s, actor);
      if ("code" in planned) return false;
      if (planned.character) return true;
      return run(cave.typedSteps(s, planned.key, actor), (point) =>
        resolveLiveDecision(point, undefined),
      ).result.ok;
    }
    return {
      read: () => read(),
      act,
      accepts,
      decide,
      characterTalk,
      explanations: (position: number, view: ReasonView = "player") => {
        const lines = reasons.get(position)?.[view];
        return lines?.length ? lines : undefined;
      },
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
      if (entry.kind === "action") game.act(entry.action, entry.decisions);
      else if (entry.kind === "undo") game.undo();
      else if (entry.kind === "start-over") game.startOver();
    }
    if (!bytesEqual(canonicalBytes(history), canonicalBytes(game.snapshot().journal)))
      throw new Error("Inconsistent game journal");
    return game;
  }

  const boards = caveGames(cave, {
    issue: () => {
      throw new Error("A shared board issues no guests");
    },
  });

  /**
   * One shared board for signed-in visitors, journaled as cave records. Each visitor plays
   * the same structured actions as a private game. Each perceives their own turns, and the
   * characters' movements in their own place on any member's turn. A visitor is a member from
   * when they first come to the board, before any turn of their own: `joined` replays each
   * such arrival at the journal size it came at, so a rebuilt board keeps the same feeds.
   */
  function shared(
    gameId: string,
    history: readonly CaveRecord[] = [],
    joined: readonly SharedMember[] = [],
  ) {
    const board = boards.shared(gameId);
    const feed: {
      position: number;
      cause: number;
      actor: string;
      perception: PrivateGameFeedPerception;
    }[] = [];
    const reasons = new Map<number, Reasons>();
    // Each member's own view after the last turn projected for them.
    const views = new Map<string, CaveState>();
    // The members who came before a turn of their own, with the journal size they came at.
    const arrived: SharedMember[] = [];
    function join(subject: string, at: number) {
      if (views.has(subject)) return;
      const state = board.visitor(decodeOpaqueId(subject, "SubjectId")).state();
      views.set(subject, state);
      arrived.push({ subject, at });
      // A fire already burning reaches the newcomer as they come, after the board's last turn.
      for (const cue of cave.cues(undefined, state, subject))
        feed.push({
          position: feed.length + 1,
          cause: at,
          actor: subject,
          perception: { kind: "fire", ...cue },
        });
    }
    function note(actor: string, before: CaveState, record: CaveRecord, said?: string) {
      const after = board.visitor(decodeOpaqueId(actor, "SubjectId")).state();
      const speaker: PrivateGamePerson = { id: actor, name: "you", kind: "visitor" };
      const perceptions = perceive(before, after, record.events, actor, speaker, said);
      for (const perception of perceptions)
        feed.push({ position: feed.length + 1, cause: record.turn, actor, perception });
      // Every other member perceives the characters' movements in their own place, projected
      // from their own character state: under per-visitor renewal another visitor's turn moves
      // only that visitor's tinker. Words and the actor's own deeds stay with the actor.
      for (const [other, prior] of views) {
        if (other === actor) continue;
        const now = board.visitor(decodeOpaqueId(other, "SubjectId")).state();
        const seen = perceive(prior, now, moves(prior, now), other, speaker);
        // The acting visitor's own walk, perceived where the viewer is.
        const there = place(now, other);
        const was = place(before, actor) === there;
        const is = place(after, actor) === there;
        if (was !== is) seen.push({ kind: is ? "arrived" : "left", person: visitorPerson(actor) });
        for (const perception of seen)
          feed.push({ position: feed.length + 1, cause: record.turn, actor: other, perception });
        views.set(other, now);
      }
      views.set(actor, after);
      reasons.set(record.turn, reasonsFor(record, actor, before, after));
      return perceptions;
    }
    const arrivals = [...joined].sort((a, b) => a.at - b.at);
    const arrive = (size: number) => {
      while (arrivals.length && arrivals[0]!.at <= size) {
        const member = arrivals.shift()!;
        join(member.subject, member.at);
      }
    };
    for (const [index, record] of history.entries()) {
      arrive(index);
      const visitor = board.visitor(decodeOpaqueId(record.actor, "SubjectId"), record.decisions);
      const before = visitor.state();
      const result = visitor.act(record.command);
      if (result.ok) note(record.actor, before, result.record);
    }
    if (!bytesEqual(canonicalBytes(history), canonicalBytes(board.journal())))
      throw new Error("Inconsistent cave journal");
    arrive(Number.POSITIVE_INFINITY);

    /** The other members standing in `where`, each in their own state. */
    const members = (subject: string, where: string) =>
      [...views.keys()]
        .filter((m) => m !== subject)
        .filter((m) => place(board.visitor(decodeOpaqueId(m, "SubjectId")).state(), m) === where)
        .map(visitorPerson);
    function visitor(subject: string) {
      const id = decodeOpaqueId(subject, "SubjectId");
      join(subject, board.journalSize());
      const own = () => board.journal().filter((record) => record.actor === subject);
      function read(refusal?: Refusal, extra?: Partial<GameAnswer>): GameAnswer {
        const s = board.visitor(id).state();
        const last = own().at(-1);
        const explanations = last && reasons.get(last.turn)?.player;
        // The board's common score, with this visitor's own deposits and the lit lanterns.
        const view = board.visitor(id).view();
        const { score, credit } = view;
        const burningLanterns = "burningLanterns" in view ? view.burningLanterns : undefined;
        return clonePlain({
          gameId,
          guestId: subject,
          turn: own().length,
          score,
          maximumScore: treasures.length,
          outcome: s.won ? "won" : "playing",
          ...scene(s, subject),
          people: [...present(s, place(s, subject)), ...members(subject, place(s, subject))],
          credit,
          ...(burningLanterns ? { burningLanterns } : {}),
          ...(explanations?.length ? { explanations } : {}),
          ...extra,
          ...(refusal ? { refusal: { code: refusal.code, reason: refusal.reason } } : {}),
        });
      }
      function prepare(input: GameAction) {
        const before = board.visitor(id).state();
        // The board has no undo, so what burned can be put back even once it is won.
        if (before.won && input.kind !== "restore") return deny("won", "All treasures are home.");
        if (input.kind === "say")
          return policyDenied("Speech is not shared on this board. Talk to someone instead.");
        if (input.kind === "talk" && speakers.has(input.characterId))
          return policyDenied(`${The(input.characterId)} talks only in a private game.`);
        const planned = plan(input, before, subject);
        return "code" in planned ? planned : { planned, before };
      }
      function finish(
        { planned, before }: { planned: Plan; before: CaveState },
        result: Awaited<ReturnType<ReturnType<typeof board.visitor>["actLive"]>>,
      ) {
        if (!result.ok)
          return read(
            result.reason === boardChanged
              ? deny("board-changed", "Someone else moved first. Look again and retry.")
              : (planned.refused ?? policyDenied)(result.reason),
          );
        const speech = spoken(note(subject, before, result.record));
        const explanations = reasons.get(result.record.turn)?.player;
        return read(undefined, {
          ...(speech.length ? { speech } : {}),
          ...heard(planned, result.record.message),
          ...(explanations?.length ? { explanations } : { explanations: [] }),
        });
      }
      return {
        read: () => read(),
        act(input: GameAction): GameAnswer {
          const prepared = prepare(input);
          if ("code" in prepared) return read(prepared);
          return finish(prepared, board.visitor(id).act(prepared.planned.command));
        },
        async actLive(input: GameAction, choose: CaveChooser): Promise<GameAnswer> {
          const prepared = prepare(input);
          if ("code" in prepared) return read(prepared);
          const result = await board.visitor(id).actLive(prepared.planned.command, choose);
          return finish(prepared, result);
        },
        perceptions: (after: number) =>
          feed
            .filter((entry) => entry.actor === subject && entry.position > after)
            .map(({ position, cause, perception }) => clonePlain({ position, cause, perception })),
        explanations: (turn: number, view: ReasonView = "player") =>
          board.journal()[turn - 1]?.actor === subject ? reasons.get(turn)?.[view] : undefined,
      };
    }
    return {
      visitor,
      journal: board.journal,
      journalSize: board.journalSize,
      /** The members who came before a turn of their own, to keep beside the journal. */
      members: (): readonly SharedMember[] => clonePlain(arrived),
    };
  }

  return { start: (guest: Guest) => session(guest), restore, shared };
}

/** A shared board's member who came at a journal size, before any turn of their own. */
export interface SharedMember {
  readonly subject: string;
  readonly at: number;
}

type CaveEvents = Extract<CaveTurn, { ok: true }>["events"];

type ReasonView = "player" | "operator";
type Reasons = Readonly<Record<ReasonView, readonly string[]>>;
