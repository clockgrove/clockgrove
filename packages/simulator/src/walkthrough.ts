import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  bodyOf,
  canonicalSerialize,
  carriedLoad,
  emptyVisitorSenses,
  fasteningOn,
  remembersVisitorExit,
  resolveVisitorTarget,
  VISITOR_BODY_KIND,
  type VisitorSenses,
  visitorDark,
  visitorHandle,
  visitorItem,
} from "@clockgrove/kernel";
import {
  type GameAction,
  type GameSnapshot,
  ordinarySnapshot,
  type PlayableGameSession,
  type PrivateGameDefinition,
  type PrivateGameSession,
  type SkillTry,
} from "./private-game.js";
import { type Helping, helpKey } from "./private-game-together.js";
import { SCENARIO_LIMITS } from "./scenario/document.js";
import { dayPhases } from "./word.js";

type Snapshot = GameSnapshot;

/** The actions worth trying for the visitor of `snapshot`; the game refuses those that do not apply. */
export function* actions(
  policy: PrivateGameDefinition["policy"],
  snapshot: Snapshot,
): Generator<GameAction> {
  const room = policy.spaces.find(({ id }) => id === snapshot.spaceId)!;
  for (const { name } of room.exits) yield { kind: "move", exit: name };
  const fastenings = policy.game?.fastenings ?? policy.fastenings ?? [];
  // Each way past a fastening: its key or by hand, its word, force bare-handed and with each
  // carried prying tool; and fastening it again, by the same. The game refuses those that do not apply.
  function* past(target: string, at: Parameters<typeof fasteningOn>[2]): Generator<GameAction> {
    const fastening = fasteningOn(fastenings, policy.spaces, at);
    if (!fastening && !("exit" in at)) return;
    if (fastening) {
      for (const kind of ["unfasten", "fasten"] as const) {
        yield { kind, target };
        if (fastening.word !== undefined) yield { kind, target, word: fastening.word };
      }
    }
    yield { kind: "force", target };
    for (const { id } of snapshot.inventory) {
      const tool = policy.entities.find((item) => item.id === id);
      if (tool?.toolUses?.includes("pry")) yield { kind: "force", target, toolId: id };
    }
  }
  if (fastenings.length)
    for (const { name } of room.exits) yield* past(name, { spaceId: snapshot.spaceId, exit: name });
  const { points = [], win, skillTests = [] } = policy.game ?? {};
  const facts = points.map(({ when }) => when);
  if (win && "kind" in win) facts.push(win);
  // A tested act yields a skill fact a point or the win may name, so the act is worth trying.
  facts.push(...skillTests.map(({ act }) => act));
  // An act that works out know-how is worth trying as much as one that scores.
  for (const { workedOutBy } of policy.game?.knowHow ?? [])
    if (workedOutBy) facts.push(workedOutBy);
  // Where the characters stand turns on their days, letting a turn pass is worth trying: a listen
  // passes one, or a touch where a hidden thing here refuses the listen.
  const timed = daysKey(policy, snapshot.turn).length > 0;
  for (const kind of ["listen", "touch"] as const) {
    if (
      timed ||
      policy.entities.some((item) => item.discoverBy === kind) ||
      // A found condition's own actions replace the thing's discoverBy.
      policy.stateConditions?.some(
        (rule) => rule.state === "found" && rule.actions?.includes(kind),
      ) ||
      facts.some((fact) => fact.kind === "sensed" && fact.sense === kind)
    )
      yield { kind };
  }
  const visitor = {
    personaId: decodeOpaqueId(snapshot.guestId, "WorldPersonaId"),
    senses: snapshot.senses,
  };
  const lit = !visitorDark(policy, snapshot.spaceId, snapshot.state, snapshot.senses);
  const here = { ...visitor, spaceId: snapshot.spaceId };
  const protectedItems = policy.entities.some((item) => item.discoverBy || item.group);
  // The operand that reaches the thing: its shown id, or its name when a group or another thing
  // makes the id ambiguous here.
  const operand = <Id extends string>(objectId: string, view: { id: Id; name: string }) => {
    if (!protectedItems) return view.id;
    for (const target of [view.id, view.name]) {
      const resolved = resolveVisitorTarget(policy, snapshot, here, target);
      // An action's operand is whatever the visitor may type; the game resolves it.
      if (resolved.ok && resolved.objectId === objectId) return target as Id;
    }
    return view.id;
  };
  const local = snapshot.state.entities.flatMap((entity) => {
    if (entity.spaceId !== snapshot.spaceId) return [];
    const item = policy.entities.find(({ id }) => id === entity.objectId);
    if (!item) return [];
    const view = visitorItem(policy, visitor, item, lit);
    // In the light a group reads as one thing, unless this one was shown to the visitor.
    return view && view.id === visitorHandle(policy, item)
      ? [{ entity, item, shown: view.id, objectId: operand(entity.objectId, view) }]
      : [];
  });
  // Help from the people here ([together](../../kernel/docs/together.md)): a leg up or a steadied
  // way where one takes it, a lift of what is too much for one, a hold of what one carries, a yes
  // to an ask (a gift's too), and letting go.
  const people = snapshot.people.map(({ id }) => id);
  // Where a hidden thing refuses both, asking a character here to keep quiet passes the turn; unlike
  // a talk, it has the character take no act.
  if (timed)
    for (const { id, kind } of snapshot.people)
      if (kind === "inhabitant") yield { kind: "hush", characterId: id };
  for (const { name, way } of room.exits)
    for (const personId of people) {
      if (way?.high) yield { kind: "leg-up", exit: name, personId };
      if (way?.steady) yield { kind: "steady", exit: name, personId };
    }
  for (const line of snapshot.together ?? []) {
    if (line.kind === "asked")
      yield {
        kind: "accept",
        personId: line.person.id,
        help: line.help,
        ...(line.objectId !== undefined && {
          objectId: decodeOpaqueId(line.objectId, "ObjectId"),
        }),
        ...(line.exit !== undefined && { exit: line.exit }),
      };
  }
  if (snapshot.together?.length) yield { kind: "let-go" };
  const body = bodyOf(policy, VISITOR_BODY_KIND);
  for (const { entity, item, shown, objectId } of local) {
    const held = snapshot.inventory.some(({ id }) => id === shown);
    if (entity.containment?.kind === "object") {
      yield { kind: held ? "drop" : "pickup", objectId };
      if (
        !held &&
        policy.carrying &&
        carriedLoad(policy, snapshot.state, body, [entity.objectId]).band === "too-much"
      )
        for (const personId of people) yield { kind: "lift", objectId, personId };
    }
    if (item.light) {
      for (const kind of ["light", "extinguish"] as const) {
        if (
          snapshot.senses.burning.includes(entity.objectId) === (kind === "extinguish") ||
          facts.some((fact) => fact.kind === "sensed" && fact.sense === kind)
        )
          yield { kind, target: objectId };
      }
    }
    // Where hands count, someone here may hold what the visitor carries for them.
    if (held && policy.carrying)
      for (const personId of people) yield { kind: "hold", objectId, personId };
    if (fastenings.length) yield* past(objectId, { entityId: entity.objectId });
    if (held) {
      for (const { objectId: containerId } of local) {
        if (objectId !== containerId) yield { kind: "put", objectId, containerId };
      }
    }
    for (const use of item.toolUses ?? []) {
      for (const { objectId: targetId, item: target } of local) {
        if (target.visitorUses?.includes(use))
          yield { kind: "use", use, toolId: objectId, targetId };
      }
    }
  }
  const knowHow = policy.game?.knowHow ?? [];
  for (const { item, objectId } of local)
    if (knowHow.some(({ readIn }) => readIn?.includes(item.id))) yield { kind: "read", objectId };
  // Teaching a character only matters when another visitor could learn it from them.
  const shared = (policy.game?.visitors?.maximum ?? 1) > 1;
  for (const { id: knowHowId } of knowHow) {
    for (const character of policy.game?.characters ?? [])
      if (people.includes(character.id)) {
        yield { kind: "learn", knowHow: knowHowId, from: character.id };
        if (shared) yield { kind: "teach", knowHow: knowHowId, to: character.id };
      }
    for (const person of snapshot.people)
      if (person.kind === "visitor") yield { kind: "teach", knowHow: knowHowId, to: person.id };
  }
  if (snapshot.tiredness?.level) yield { kind: "rest" };
}

/**
 * How far the characters are into their days, for a position key: where one will stand next decides
 * who can help or teach. Empty where no character can do either, as nothing else a search tries
 * depends on it.
 */
export function daysKey(policy: PrivateGameDefinition["policy"], turn: number): number[] {
  const matters =
    !!policy.carrying ||
    !!policy.game?.knowHow?.length ||
    policy.spaces.some((space) => space.exits.some(({ way }) => way));
  return matters ? dayPhases(policy.game?.characters ?? [], turn) : [];
}

/**
 * Senses as a position key holds them, whole or for one visitor: the order lights were lit or
 * things found cannot affect a turn, the kernel asks only whether each is there.
 */
export function sensesKey(policy: PrivateGameDefinition["policy"]) {
  // A walked passage only matters to a turn when it lets the visitor take an unlit exit of a dark
  // room; every other crossing is guidance alone and must not split positions. The key holds the
  // set of such exits remembered, so crossing a passage back adds nothing.
  const unlitExits = policy.spaces.flatMap((room) =>
    room.dark ? room.exits.filter((exit) => !exit.lit).map((exit) => ({ room, exit })) : [],
  );
  const relevance = new Map<string, string[]>();
  // Turns share unchanged crossings, so most are known by identity before serializing.
  const known = new WeakMap<VisitorSenses["crossings"][number], string[]>();
  function remembered(crossing: VisitorSenses["crossings"][number]) {
    const seen = known.get(crossing);
    if (seen) return seen;
    const key = canonicalSerialize(crossing);
    let exits = relevance.get(key);
    if (exits === undefined) {
      const visitor = {
        personaId: crossing.personaId,
        senses: { ...emptyVisitorSenses, crossings: [crossing] },
      };
      exits = unlitExits
        .filter(({ room, exit }) => remembersVisitorExit(policy, visitor, room, exit))
        .map(({ room, exit }) => canonicalSerialize([room.id, exit.name]));
      relevance.set(key, exits);
    }
    known.set(crossing, exits);
    return exits;
  }
  return {
    all: (senses: VisitorSenses) => ({
      ...senses,
      burning: [...senses.burning].sort(),
      discoveries: senses.discoveries.map((d) => canonicalSerialize(d)).sort(),
      crossings: [
        ...new Set(
          senses.crossings.flatMap((crossing) =>
            remembered(crossing).map((exit) => canonicalSerialize([crossing.personaId, exit])),
          ),
        ),
      ].sort(),
    }),
    /** What `personaId` found and remembers, without naming them. */
    of: (senses: VisitorSenses, personaId: string) => ({
      discoveries: senses.discoveries
        .flatMap((found) => (found.personaId === personaId ? [found.objectId] : []))
        .sort(),
      crossings: [
        ...new Set(
          senses.crossings.flatMap((crossing) =>
            crossing.personaId === personaId ? remembered(crossing) : [],
          ),
        ),
      ].sort(),
    }),
  };
}

export interface Position {
  spaceId: string;
  /** The points earned here. */
  earned: readonly string[];
  /**
   * What a report can tell of this position, each a JSON array: `here` and the place, each declared
   * thing and where it is (`held`, `in` a container or `at` a place), each fastening's condition
   * and each brace.
   */
  facts: readonly string[];
  route: GameAction[];
  previous: Position[];
  moves: { action: GameAction; target: Position }[];
  remaining: number;
}

type Fork = () => Pick<PrivateGameSession, "act" | "undo" | "snapshot"> &
  Partial<Pick<PlayableGameSession, "referee" | "helping">>;

/** The discoveries the referee could rule for `game`'s visitor where they stand, as actions. */
export function refereeFinds(game: Partial<Pick<PlayableGameSession, "referee">>): GameAction[] {
  const action = "search";
  const menu = game.referee?.({ action });
  if (!menu?.ok) return [];
  return menu.request.offers.flatMap((offer) =>
    offer.kind === "found"
      ? [{ kind: "referee", action, ruling: { kind: "found", thing: offer.thing } }]
      : [],
  );
}

/**
 * With tests of skill, every act may also be claimed a good or a poor try; the game refuses a
 * claim on an act no test covers. Without tests, the actions as they are.
 */
function* withTries(
  policy: PrivateGameDefinition["policy"],
  plain: readonly GameAction[],
): Generator<GameAction> {
  const tests = !!policy.game?.skillTests?.length;
  for (const action of plain) {
    yield action;
    if (!tests || action.kind === "referee" || action.kind === "try") continue;
    for (const result of ["good", "poor"] as const)
      yield { kind: "try", result, action: action as SkillTry["action"] };
  }
}

/** The fair play's shortest win: what a player without an app that runs tests of skill can do. */
export function shortestWalkthrough(
  policy: PrivateGameDefinition["policy"],
  fork: Fork,
): GameAction[] | undefined {
  if (!policy.game?.win) return undefined;
  return explore(policy, fork, "first-win").winning[0]?.route;
}

export function explore(
  policy: PrivateGameDefinition["policy"],
  fork: Fork,
  mode: "first-win" | "complete",
  limit = Infinity,
  /** Also claim each good and poor try, as an app that runs tests of skill may. */
  tries = false,
) {
  const positions = new Map<string, Position>();
  const reached = new Set<string>();
  const winning: Position[] = [];
  let complete = true;

  const normal = sensesKey(policy).all;
  const declared = new Set(policy.entities.map(({ id }) => id));
  const fastenings = policy.game?.fastenings ?? policy.fastenings ?? [];
  function facts({ spaceId, state, possessions, latches = {}, braces = [] }: Snapshot) {
    const held = new Set(possessions.map(({ objectId }) => objectId as string));
    return [
      ["here", spaceId],
      ...state.entities.flatMap(({ objectId, spaceId: at, containment }) => {
        if (!declared.has(objectId)) return [];
        if (held.has(objectId)) return [["thing", objectId, "held"]];
        const container = containment?.containerId;
        return [["thing", objectId, ...(container ? ["in", container] : ["at", at])]];
      }),
      ...fastenings.map((f) => [
        "fastening",
        f.id,
        latches[f.id] ?? (f.fastened ? "fastened" : "open"),
      ]),
      ...braces.map((b) => ["brace", b.objectId, b.spaceId, b.exit]),
    ].map((fact) => JSON.stringify(fact));
  }

  function visit(snapshot: Snapshot, helping: Helping | undefined, route: GameAction[]) {
    const { spaceId, state, inventory, earned, outcome, knowHow = [], tiredness } = snapshot;
    // Journal offsets and point order cannot affect a turn: the kernel asks only whether each is there.
    const key = canonicalSerialize([
      spaceId,
      state.entities,
      normal(snapshot.senses),
      inventory.map(({ id }) => id).sort(),
      // Help in force or asked for makes a different position: a lift moves two as one. It is
      // keyed by who and what, as shared play keys it, never by words two people may share.
      helpKey(helping),
      earned.map(({ id }) => id).sort(),
      outcome,
      snapshot.latches ?? {},
      snapshot.braces ?? [],
      // How a person came by know-how cannot affect a turn, only whether they hold it.
      knowHow.map(({ id }) => id).sort(),
      tiredness?.level ?? 0,
      daysKey(policy, snapshot.turn),
    ]);
    const known = positions.get(key);
    if (known) return known;
    if (positions.size >= limit) {
      complete = false;
      return undefined;
    }
    for (const point of earned) reached.add(point.id);
    const position: Position = {
      spaceId,
      earned: earned.map(({ id }) => id),
      // Only a complete search reports; the shortest walkthrough tells nothing of a position.
      facts: mode === "complete" ? facts(snapshot) : [],
      route,
      previous: [],
      moves: [],
      remaining: outcome === "won" ? 0 : Infinity,
    };
    positions.set(key, position);
    if (outcome === "won") winning.push(position);
    return position;
  }

  // Map iteration picks up newly discovered positions in BFS order, so first arrival is shortest.
  const first = fork();
  const initial = ordinarySnapshot(first.snapshot());
  const start = visit(initial, first.helping?.(), [])!;
  search: for (const position of positions.values()) {
    if (!position.remaining || initial.turn + position.route.length >= SCENARIO_LIMITS.steps)
      continue;
    const game = fork();
    for (const action of position.route) game.act(action);
    const plain = [...actions(policy, ordinarySnapshot(game.snapshot())), ...refereeFinds(game)];
    for (const action of tries ? withTries(policy, plain) : plain) {
      if (game.act(action).refusal) continue;
      const target = visit(ordinarySnapshot(game.snapshot()), game.helping?.(), [
        ...position.route,
        action,
      ]);
      if (!target) break search;
      if (mode === "complete") {
        target.previous.push(position);
        position.moves.push({ action, target });
      } else if (!target.remaining) break search;
      game.undo();
    }
  }

  return { start, winning, reached, positions: positions.size, complete };
}
