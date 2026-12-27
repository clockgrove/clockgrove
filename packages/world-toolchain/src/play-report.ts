import type { Step } from "./play-actions.js";

interface Edge {
  from: number;
  to: number;
  step: Step;
  spaceId: string | null;
  durationMs: string;
  awards: string[];
  sources?: string[];
  fatalFor?: number[];
  death?: "final" | "setback";
}

interface Visit {
  awarded: string[];
  elapsedMs: string;
  ending?: string;
  won: boolean;
  incoming: Edge[];
  deadEnd?: boolean;
}

/** Position zero precedes a variable opening, otherwise it follows seating. First incoming edges form a shortest-path tree. */
export function playReport(points: string[], goals: string[], initialAwards: string[]) {
  const visits: Visit[] = [];
  const edges: Edge[] = [];
  const blocked: { from: number; step: Step; reason: string }[] = [];
  function connect(edge: Edge) {
    edges.push(edge);
    visits[edge.to]!.incoming.push(edge);
  }
  function route(index: number) {
    const steps: Step[] = [];
    while (index !== 0) {
      const edge = visits[index]!.incoming[0]!;
      steps.push(edge.step);
      index = edge.from;
    }
    return steps.reverse();
  }

  function finish(complete: boolean, forced: (index: number) => boolean | null) {
    const wins = new Set<number>();
    const reached = new Set<string>();
    for (const [index, visit] of visits.entries()) {
      if (visit.won && visit.ending !== undefined) {
        wins.add(index);
        reached.add(visit.ending);
      }
    }
    const first = wins.values().next().value;
    // Set iteration includes newly discovered predecessors, even around cycles.
    function backwards(destinations: Set<number>) {
      for (const at of destinations)
        for (const edge of visits[at]!.incoming) destinations.add(edge.from);
      return destinations;
    }

    const closed: { edge: number; kind: string; goal: string }[] = [];
    function describe(kind: "point" | "win", goal: string) {
      const start =
        kind === "point"
          ? initialAwards.includes(goal)
          : visits[0]!.won && visits[0]!.ending === goal;
      const targets: number[] = [];
      const possible = new Set<number>();
      const achieves = (edge: Edge) => {
        const next = visits[edge.to]!;
        return kind === "point" ? edge.awards.includes(goal) : next.won && next.ending === goal;
      };
      for (const [index, edge] of edges.entries()) {
        if (achieves(edge)) {
          targets.push(index);
          possible.add(edge.from);
        }
      }
      if (complete) {
        backwards(possible);
        for (const [index, edge] of edges.entries()) {
          if (!possible.has(edge.from) || possible.has(edge.to)) continue;
          // Awards are per player, but the first award satisfies the shared point goal.
          if (kind === "point" && visits[edge.from]!.awarded.includes(goal)) continue;
          if (achieves(edge)) continue;
          closed.push({ edge: index, kind, goal });
        }
      }
      const target = targets.length ? edges[targets[0]!] : undefined;
      return {
        kind,
        goal,
        start,
        targets,
        attainable: start || target ? true : complete ? false : null,
        walkthrough: start ? [] : target ? [...route(target.from), target.step] : null,
      };
    }
    const destinations = [
      ...points.map((id) => describe("point", id)),
      ...goals.map((id) => describe("win", id)),
    ];
    const traps = [];
    backwards(wins);
    const deaths = edges.flatMap(({ death, to }, edge) =>
      death
        ? [
            {
              edge,
              death,
              ...(death === "setback" && {
                canWin: wins.has(to) ? true : complete ? false : null,
                forcedWin: forced(to),
              }),
            },
          ]
        : [],
    );
    if (complete) {
      for (const [index, edge] of edges.entries()) {
        if (!wins.has(edge.from) || wins.has(edge.to)) continue;
        const next = visits[edge.to]!;
        const how =
          next.ending !== undefined
            ? { ending: next.ending }
            : { stranded: next.deadEnd ? "no legal continuation" : "no path to a win" };
        traps.push({ edge: index, how, lasting: "rest of game" });
      }
    }
    const lost = visits.findIndex((visit, index) =>
      complete && wins.size
        ? !wins.has(index)
        : !visit.won && (visit.ending !== undefined || !!visit.deadEnd),
    );
    return {
      reached: [...reached],
      deaths,
      walkthrough: first === undefined ? null : route(first),
      elapsedMs: first === undefined ? null : visits[first]!.elapsedMs,
      loss: lost < 0 ? null : route(lost),
      lostEnding: lost < 0 ? null : (visits[lost]!.ending ?? null),
      routes: { complete, goals: destinations, edges, blocked, ...(complete && { closed }) },
      ...(complete && { traps, unreachable: goals.filter((id) => !reached.has(id)) }),
    };
  }
  return { visits, connect, blocked, finish };
}
