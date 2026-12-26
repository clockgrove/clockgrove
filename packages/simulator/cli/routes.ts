import type { Fastening } from "@clockgrove/world-pack-sdk";
import type { CaveState } from "../src/cave.js";
import { type GameAction, type PrivateGameDefinition, SCENARIO_LIMITS } from "../src/index.js";
import type { Position } from "../src/walkthrough.js";

type Policy = PrivateGameDefinition["policy"];

/** One way past something that holds the player back, and whether the pack's author wrote it. */
export interface Way {
  /** A fastening's id, or a cave guard's place and exit as `place/exit`. */
  readonly past: string;
  readonly by: "key" | "word" | "hand" | "force" | "tool" | "load";
  /** The key or tool it takes. */
  readonly with?: string;
  /** False for a way only the general rules allow: forcing. */
  readonly written: boolean;
  readonly words: string;
}

/**
 * A set of ways past that reaches a goal, in the fewest turns it can: no route to the goal gets by
 * with fewer ways in as few turns. A forced shortcut is listed beside a longer route around it.
 */
export interface Route {
  readonly written: boolean;
  readonly ways: readonly Way[];
  readonly turns: number;
  readonly words: string;
}

/** A goal: a declared point, by its id, or the win. A point may be named `win` too. */
export interface Goal {
  readonly goal: string;
  readonly kind: "point" | "win";
}

/** A goal's key in a graph: the win, or a point apart from it whatever its id. */
export const goalKey = ({ goal, kind }: Goal) => (kind === "win" ? "win" : `point:${goal}`);

export interface RouteReport {
  /** Each goal, declared points first and then `win`, with every route found to it. */
  readonly goals: readonly (Goal & { readonly routes: readonly Route[] })[];
  /** Each route that sealed fastenings close, found by searching again with the seals lifted. */
  readonly closed?: readonly (Goal & {
    readonly route: Route;
    readonly sealedBy: readonly string[];
  })[];
  /** False when a search stopped at the position limit: the routes listed are real, but not all. */
  readonly complete: boolean;
  /** The steps the route searches took, counted against the position limit. */
  readonly checked: number;
  readonly words: string;
}

/**
 * A searched game: each node's goals by key and its edges, each a turn, with the way past it takes,
 * if any. A route ends within `budget` turns.
 */
export interface Graph<Node, Act = unknown> {
  readonly start: Node;
  readonly budget?: number;
  goals(node: Node): readonly string[];
  edges(
    node: Node,
  ): Iterable<{ readonly to: Node; readonly act: Act; readonly way?: Way | undefined }>;
}

const wayKey = (way: Way) => JSON.stringify([way.past, way.by, way.with ?? null]);
/** Whether every way of sorted `part` is in sorted `whole`. */
function within(part: readonly string[], whole: readonly string[]) {
  let i = 0;
  for (const key of whole) if (key === part[i]) i++;
  return i === part.length;
}

interface Label {
  readonly set: readonly string[];
  readonly turns: number;
}
/** Whether `a` gets by with no more ways than `b`, in no more turns. */
const covers = (a: Label, b: Label) => a.turns <= b.turns && within(a.set, b.set);

/**
 * Every set of ways that reaches each goal from the start, each in its fewest turns, but for a set
 * that a smaller one covers in as few turns. Each node keeps only the sets with turns that no other
 * kept there covers; past `limit` kept sets, the search stops incomplete.
 */
export function findRoutes<Node>(graph: Graph<Node>, order: readonly Goal[], limit: number) {
  const ways = new Map<string, Way>();
  const kept = new Map<Node, Label[]>();
  const found = new Map<string, Label[]>(order.map((goal) => [goalKey(goal), []]));
  const queue: [Node, Label][] = [];
  const budget = graph.budget ?? Infinity;
  let checked = 0;
  let complete = true;
  const least = (labels: Label[], label: Label) =>
    labels.some((other) => covers(other, label))
      ? undefined
      : [...labels.filter((other) => !covers(label, other)), label];

  function add(node: Node, label: Label) {
    const labels = least(kept.get(node) ?? [], label);
    if (!labels) return true;
    if (checked >= limit) return (complete = false);
    checked++;
    kept.set(node, labels);
    queue.push([node, label]);
    for (const goal of graph.goals(node)) {
      const routes = found.get(goal);
      const next = routes && least(routes, label);
      if (next) found.set(goal, next);
    }
    return true;
  }

  add(graph.start, { set: [], turns: 0 });
  // Each edge is one turn, so the queue holds labels in the order of their turns.
  search: for (const [node, label] of queue) {
    // Another label covers this one since: everything this one finds, that one finds as soon.
    if (!kept.get(node)!.includes(label) || label.turns >= budget) continue;
    for (const { to, way } of graph.edges(node)) {
      let set = label.set;
      if (way) {
        const key = wayKey(way);
        ways.set(key, way);
        if (!set.includes(key)) set = [...set, key].sort();
      }
      if (!add(to, { set, turns: label.turns + 1 })) break search;
    }
  }

  const route = ({ set, turns }: Label): Route => {
    const used = set.map((key) => ways.get(key)!);
    return {
      written: used.every((way) => way.written),
      ways: used,
      turns,
      words: used.length
        ? used.map((way) => way.words).join(" ")
        : "Nothing fastened or guarded stands in the way.",
    };
  };
  const goals = order.map((goal) => ({
    ...goal,
    routes: found
      .get(goalKey(goal))!
      .map(route)
      .sort(
        (a, b) =>
          Number(b.written) - Number(a.written) ||
          a.ways.length - b.ways.length ||
          a.turns - b.turns ||
          a.words.localeCompare(b.words),
      ),
  }));
  return { goals, complete, checked };
}

export function report(
  searches: readonly ReturnType<typeof findRoutes>[],
  closed?: RouteReport["closed"],
): RouteReport {
  const [{ goals }] = searches as [ReturnType<typeof findRoutes>];
  const complete = searches.every((search) => search.complete);
  const checked = searches.reduce((sum, search) => sum + search.checked, 0);
  return {
    goals,
    ...(closed && { closed }),
    complete,
    checked,
    words: complete
      ? "These are all the routes to each goal."
      : `The route search stopped at the position limit after ${checked} steps: every route listed is real, but there may be more.`,
  };
}

/**
 * The routes a seal closes: those found with the seals lifted and not with them. A seal lets its
 * fastening open only to its key, so it closes each other way past it the route takes.
 */
export function sealedRoutes(
  sealed: ReturnType<typeof findRoutes>,
  unsealed: ReturnType<typeof findRoutes>,
  seals: ReadonlySet<string>,
): NonNullable<RouteReport["closed"]> {
  const same = (a: Route, b: Route) =>
    a.ways.length === b.ways.length && a.ways.every((way, i) => wayKey(way) === wayKey(b.ways[i]!));
  return unsealed.goals.flatMap(({ routes, ...goal }) => {
    const open = sealed.goals.find((entry) => goalKey(entry) === goalKey(goal))?.routes ?? [];
    return routes.flatMap((route) =>
      open.some((other) => same(route, other))
        ? []
        : [
            {
              ...goal,
              route,
              sealedBy: [
                ...new Set(
                  route.ways.flatMap(({ past, by }) =>
                    seals.has(past) && by !== "key" ? [past] : [],
                  ),
                ),
              ],
            },
          ],
    );
  });
}

function spaceName(policy: Policy, id: string) {
  return policy.spaces.find((space) => space.id === id)?.name ?? id;
}

function thingName(policy: Policy, id: string) {
  return policy.entities.find((item) => item.id === id)?.name ?? id;
}

/** "The lock on the way north from Lighthouse hall", "the nails on the Chair". */
function holding(policy: Policy, fastening: Fastening) {
  const kind = fastening.kind === "nail" ? "nails" : fastening.kind;
  const { on } = fastening;
  return "exit" in on
    ? `The ${kind} on the way ${on.exit} from ${spaceName(policy, on.spaceId)}`
    : `The ${kind} on the ${thingName(policy, on.entityId)}`;
}

/** A fastening's condition among a position's facts, whatever its id holds. */
function condition(facts: readonly string[], id: string) {
  const prefix = `${JSON.stringify(["fastening", id]).slice(0, -1)},`;
  const fact = facts.find((line) => line.startsWith(prefix));
  return fact && (JSON.parse(fact) as string[])[2];
}

/** The ordinary search's graph: a way is a fastening opened or broken by the move. */
export function ordinaryGraph(policy: Policy, start: Position): Graph<Position, GameAction> {
  const fastenings = policy.game?.fastenings ?? policy.fastenings ?? [];
  function way(from: Position, action: GameAction, to: Position): Way | undefined {
    for (const fastening of fastenings) {
      const before = condition(from.facts, fastening.id);
      const after = condition(to.facts, fastening.id);
      if (before === after) continue;
      const subject = holding(policy, fastening);
      if (after === "broken") {
        const tool = action.kind === "force" ? action.toolId : undefined;
        return {
          past: fastening.id,
          by: "force",
          ...(tool && { with: tool }),
          written: false,
          words: `${subject} can be forced ${tool ? `with the ${thingName(policy, tool)}` : "by hand"}.`,
        };
      }
      if (after !== "open" || before !== "fastened" || action.kind !== "unfasten") continue;
      const key = fastening.keyId;
      if (key && from.facts.includes(JSON.stringify(["thing", key, "held"])))
        return {
          past: fastening.id,
          by: "key",
          with: key,
          written: true,
          words: `${subject} opens with its key, the ${thingName(policy, key)}.`,
        };
      if (action.word !== undefined)
        return {
          past: fastening.id,
          by: "word",
          written: true,
          words: `${subject} opens to its word, "${fastening.word}".`,
        };
      return {
        past: fastening.id,
        by: "hand",
        written: true,
        words: `${subject} opens by hand from its inside.`,
      };
    }
    return undefined;
  }
  const points = (position: Position) =>
    position.earned.map((goal) => goalKey({ goal, kind: "point" }));
  return {
    start,
    budget: SCENARIO_LIMITS.steps,
    goals: (position) => (position.remaining ? points(position) : [...points(position), "win"]),
    edges: (position) =>
      position.moves.map(({ action, target }) => ({
        to: target,
        act: action,
        way: way(position, action, target),
      })),
  };
}

/** The goals of an ordinary game: each declared point, then `win`. */
export function ordinaryGoals(policy: Policy): Goal[] {
  return [
    ...(policy.game?.points ?? []).map(({ id }) => ({ goal: id, kind: "point" as const })),
    { goal: "win", kind: "win" },
  ];
}

/**
 * Why `step` from `before` to `after` loses the game: the goals it puts out of reach, and each
 * thing it changed that no play from `after` ever changes back, in words.
 */
export function trapHow<Node>(
  graph: Graph<Node> & { facts(node: Node): readonly string[] },
  order: readonly Goal[],
  before: Node,
  after: Node,
  words: (fact: string) => string,
) {
  const ahead = new Set<Node>([after]);
  for (const node of ahead) for (const { to } of graph.edges(node)) ahead.add(to);
  const behind = new Set<Node>([before]);
  for (const node of behind) for (const { to } of graph.edges(node)) behind.add(to);
  const reaches = (nodes: Set<Node>, goal: string) =>
    [...nodes].some((node) => graph.goals(node).includes(goal));
  const lost = order.filter(
    (goal) => reaches(behind, goalKey(goal)) && !reaches(ahead, goalKey(goal)),
  );
  const now = new Set(graph.facts(after));
  const lasting = graph
    .facts(before)
    .filter(
      (fact) => !now.has(fact) && ![...ahead].some((node) => graph.facts(node).includes(fact)),
    )
    .map(words);
  return {
    lost,
    lasting,
    words: lost.length
      ? `After it, ${listed(lost)} can no longer be reached. ${lasting.join(" ")}`.trim()
      : "After it, too few turns remain to win.",
  };
}

/** `the point "a"`, `the points "a" and "b" and the win`, `the win`. */
function listed(goals: readonly Goal[]) {
  const or = (names: readonly string[]) =>
    names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]!;
  const points = goals.flatMap(({ goal, kind }) => (kind === "point" ? [`"${goal}"`] : []));
  return or([
    ...(points.length ? [`the point${points.length > 1 ? "s" : ""} ${or(points)}`] : []),
    ...(goals.some(({ kind }) => kind === "win") ? ["the win"] : []),
  ]);
}

/** A fact of an ordinary game's position that an act lost for good, in words. */
export function ordinaryFactWords(policy: Policy) {
  return (fact: string) => {
    const [kind, id = "", where, at = ""] = JSON.parse(fact) as string[];
    if (kind === "here") return `You can never get back to ${spaceName(policy, id)}.`;
    if (kind === "fastening") {
      const fastening = (policy.game?.fastenings ?? policy.fastenings)!.find((f) => f.id === id)!;
      return `${holding(policy, fastening)} can never be ${where} again.`;
    }
    const thing = thingName(policy, id);
    if (kind === "brace")
      return `The ${thing} can never again be set against the way ${at} from ${spaceName(policy, where!)}.`;
    if (where === "held") return `You can never hold the ${thing} again.`;
    if (where === "in") return `The ${thing} can never be back in the ${thingName(policy, at)}.`;
    return `The ${thing} can never be back in ${spaceName(policy, at)}.`;
  };
}

/** Every act from a winnable position into a trapped one, once per place and act. */
export function trapsOf<Node, Act>(
  nodes: Iterable<Node>,
  graph: Graph<Node, Act>,
  trapped: (node: Node) => boolean,
  how: (before: Node, after: Node) => object,
  act: (node: Node, act: Act) => { key: string; report: object },
) {
  const traps = new Map<string, object>();
  for (const node of nodes) {
    if (trapped(node)) continue;
    for (const { to, act: taken } of graph.edges(node)) {
      if (!trapped(to)) continue;
      const { key, report } = act(node, taken);
      if (!traps.has(key)) traps.set(key, { ...report, how: how(node, to) });
    }
  }
  return [...traps.values()];
}

/** A cave's guards: each passed with its key or a light enough load, or opened with its tool. */
export function caveWay(
  policy: Policy,
  before: CaveState,
  action: string,
  after: CaveState,
): Way | undefined {
  const cave = policy.game!.cave!;
  const home = policy.entrySpaceId;
  const place = (state: CaveState) =>
    state.visitors.find(({ actor }) => actor === "solo")?.place ?? home;
  const opened = after.opened.find((i) => !before.opened.includes(i));
  const index =
    opened ??
    (action.startsWith("go ") && place(before) !== place(after)
      ? cave.guards.findIndex((g) => g.from === place(before) && g.exit === action.slice(3))
      : -1);
  const guard = cave.guards[index];
  if (!guard) return undefined;
  const past = `${guard.from}/${guard.exit}`;
  const subject = `The way ${guard.exit} from ${spaceName(policy, guard.from)}`;
  if ("toolId" in guard)
    return opened === undefined
      ? undefined
      : {
          past,
          by: "tool",
          with: guard.toolId,
          written: true,
          words: `${subject} opens with the ${thingName(policy, guard.toolId)}.`,
        };
  if ("keyId" in guard)
    return {
      past,
      by: "key",
      with: guard.keyId,
      written: true,
      words: `${subject} lets you past with its key, the ${thingName(policy, guard.keyId)}.`,
    };
  return {
    past,
    by: "load",
    written: true,
    words: `${subject} lets you past carrying no more than ${guard.maximumLoad}.`,
  };
}

/** A cave position's facts, each a JSON array: the place, each item's slot, the light. */
export function caveFacts(policy: Policy, state: CaveState) {
  const cave = policy.game!.cave!;
  const solo = state.visitors.find(({ actor }) => actor === "solo")?.place ?? policy.entrySpaceId;
  return [
    ["here", solo],
    ...state.locations.map((slot, i) => ["item", cave.items[i]!.id, slot]),
    ...(state.lit ? [["lit"]] : []),
  ].map((fact) => JSON.stringify(fact));
}

export function caveFactWords(policy: Policy) {
  return (fact: string) => {
    const [kind, id = "", where] = JSON.parse(fact) as [string, string?, unknown?];
    if (kind === "here") return `You can never get back to ${spaceName(policy, id)}.`;
    if (kind === "lit") return "Your light can never burn again.";
    const thing = thingName(policy, id);
    if (where && typeof where === "object" && "room" in where)
      return `The ${thing} can never be back in ${spaceName(policy, String(where.room))}.`;
    if (where && typeof where === "object" && "holder" in where)
      return `You can never hold the ${thing} again.`;
    return `The ${thing} can never be back with the ${String(where)}.`;
  };
}
