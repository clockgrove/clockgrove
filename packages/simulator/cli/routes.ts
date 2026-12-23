import type { Fastening } from "@clockgrove/world-pack-sdk";
import type { CaveState } from "../src/cave.js";
import type { GameAction, PrivateGameDefinition } from "../src/index.js";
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

/** A least set of ways past that reaches a goal: no route to it gets by with fewer. */
export interface Route {
  readonly written: boolean;
  readonly ways: readonly Way[];
  readonly words: string;
}

export interface RouteReport {
  /** Each goal, declared points first and then `win`, with every route found to it. */
  readonly goals: readonly { readonly goal: string; readonly routes: readonly Route[] }[];
  /** Each route that sealed fastenings close, found by searching again with the seals lifted. */
  readonly closed?: readonly {
    readonly goal: string;
    readonly route: Route;
    readonly sealedBy: readonly string[];
  }[];
  /** False when a search stopped at the position limit: the routes listed are real, but not all. */
  readonly complete: boolean;
  /** The steps the route searches took, counted against the position limit. */
  readonly checked: number;
  readonly words: string;
}

/** A searched game: each node's goals and its edges, each with the way past it takes, if any. */
export interface Graph<Node, Act = unknown> {
  readonly start: Node;
  goals(node: Node): readonly string[];
  edges(
    node: Node,
  ): Iterable<{ readonly to: Node; readonly act: Act; readonly way?: Way | undefined }>;
}

const wayKey = (way: Way) => `${way.past}\n${way.by}\n${way.with ?? ""}`;
/** Whether every way of sorted `part` is in sorted `whole`. */
function within(part: readonly string[], whole: readonly string[]) {
  let i = 0;
  for (const key of whole) if (key === part[i]) i++;
  return i === part.length;
}

/**
 * Every least set of ways that reaches each goal, from the start. Each node keeps only the sets
 * that no smaller set reaching it covers; past `limit` kept sets, the search stops incomplete.
 */
export function findRoutes<Node>(graph: Graph<Node>, order: readonly string[], limit: number) {
  const ways = new Map<string, Way>();
  const kept = new Map<Node, (readonly string[])[]>();
  const found = new Map<string, (readonly string[])[]>(order.map((goal) => [goal, []]));
  const queue: [Node, readonly string[]][] = [];
  let checked = 0;
  let complete = true;
  const least = (sets: (readonly string[])[], set: readonly string[]) =>
    sets.some((other) => within(other, set))
      ? undefined
      : [...sets.filter((other) => !within(set, other)), set];

  function add(node: Node, set: readonly string[]) {
    const sets = least(kept.get(node) ?? [], set);
    if (!sets) return true;
    if (checked >= limit) return (complete = false);
    checked++;
    kept.set(node, sets);
    queue.push([node, set]);
    for (const goal of graph.goals(node)) {
      const routes = found.get(goal);
      const next = routes && least(routes, set);
      if (next) found.set(goal, next);
    }
    return true;
  }

  add(graph.start, []);
  search: for (const [node, set] of queue) {
    // A smaller set reached this node since: everything this one finds, that one finds too.
    if (!kept.get(node)!.includes(set)) continue;
    for (const { to, way } of graph.edges(node)) {
      let next = set;
      if (way) {
        const key = wayKey(way);
        ways.set(key, way);
        if (!set.includes(key)) next = [...set, key].sort();
      }
      if (!add(to, next)) break search;
    }
  }

  const route = (keys: readonly string[]): Route => {
    const used = keys.map((key) => ways.get(key)!);
    return {
      written: used.every((way) => way.written),
      ways: used,
      words: used.length
        ? used.map((way) => way.words).join(" ")
        : "Nothing fastened or guarded stands in the way.",
    };
  };
  const goals = order.map((goal) => ({
    goal,
    routes: found
      .get(goal)!
      .map(route)
      .sort(
        (a, b) =>
          Number(b.written) - Number(a.written) ||
          a.ways.length - b.ways.length ||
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

/** The routes a seal closes: those found with the seals lifted and not with them. */
export function sealedRoutes(
  sealed: ReturnType<typeof findRoutes>,
  unsealed: ReturnType<typeof findRoutes>,
  seals: ReadonlySet<string>,
): NonNullable<RouteReport["closed"]> {
  const same = (a: Route, b: Route) =>
    a.ways.length === b.ways.length && a.ways.every((way, i) => wayKey(way) === wayKey(b.ways[i]!));
  return unsealed.goals.flatMap(({ goal, routes }) => {
    const open = sealed.goals.find((entry) => entry.goal === goal)?.routes ?? [];
    return routes.flatMap((route) =>
      open.some((other) => same(route, other))
        ? []
        : [
            {
              goal,
              route,
              sealedBy: [
                ...new Set(route.ways.flatMap(({ past }) => (seals.has(past) ? [past] : []))),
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

const condition = (facts: readonly string[], id: string) =>
  facts.find((fact) => fact.startsWith(`fastening\n${id}\n`))?.split("\n")[2];

/** The ordinary search's graph: a way is a fastening opened or broken by the move. */
export function ordinaryGraph(policy: Policy, start: Position): Graph<Position, GameAction> {
  const fastenings = policy.game?.fastenings ?? [];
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
      if (key && from.facts.includes(`thing\n${key}\nheld`))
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
  return {
    start,
    goals: (position) => (position.remaining ? position.earned : [...position.earned, "win"]),
    edges: (position) =>
      position.moves.map(({ action, target }) => ({
        to: target,
        act: action,
        way: way(position, action, target),
      })),
  };
}

/** The goals of an ordinary game: each declared point, then `win`. */
export function ordinaryGoals(policy: Policy) {
  return [...(policy.game?.points ?? []).map(({ id }) => id), "win"];
}

/**
 * Why `step` from `before` to `after` loses the game: the goals it puts out of reach, and each
 * thing it changed that no play from `after` ever changes back, in words.
 */
export function trapHow<Node>(
  graph: Graph<Node> & { facts(node: Node): readonly string[] },
  order: readonly string[],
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
  const lost = order.filter((goal) => reaches(behind, goal) && !reaches(ahead, goal));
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

/** `"a"`, `"a" and "b"`, `"a", "b" and "c"`. */
function listed(goals: readonly string[]) {
  const quoted = goals.map((goal) => `"${goal}"`);
  return quoted.length > 1 ? `${quoted.slice(0, -1).join(", ")} and ${quoted.at(-1)}` : quoted[0]!;
}

/** A fact of an ordinary game's position that an act lost for good, in words. */
export function ordinaryFactWords(policy: Policy) {
  return (fact: string) => {
    const [kind, id = "", where, at = ""] = fact.split("\n");
    if (kind === "here") return `You can never get back to ${spaceName(policy, id)}.`;
    if (kind === "fastening") {
      const fastening = policy.game!.fastenings!.find((f) => f.id === id)!;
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

/** A fact of a cave position, one line each: the place, each item's slot, each opened guard, the light. */
export function caveFacts(policy: Policy, state: CaveState) {
  const cave = policy.game!.cave!;
  const solo = state.visitors.find(({ actor }) => actor === "solo")?.place ?? policy.entrySpaceId;
  return [
    `here\n${solo}`,
    ...state.locations.map((slot, i) => `item\n${cave.items[i]!.id}\n${JSON.stringify(slot)}`),
    ...(state.lit ? ["lit"] : []),
  ];
}

export function caveFactWords(policy: Policy) {
  return (fact: string) => {
    const [kind, id = "", slot = ""] = fact.split("\n");
    if (kind === "here") return `You can never get back to ${spaceName(policy, id)}.`;
    if (kind === "lit") return "Your light can never burn again.";
    const thing = thingName(policy, id);
    const where = JSON.parse(slot) as unknown;
    if (where && typeof where === "object" && "room" in where)
      return `The ${thing} can never be back in ${spaceName(policy, String(where.room))}.`;
    if (where && typeof where === "object" && "holder" in where)
      return `You can never hold the ${thing} again.`;
    return `The ${thing} can never be back with the ${String(where)}.`;
  };
}
