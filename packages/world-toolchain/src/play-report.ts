import { isDeepStrictEqual } from "node:util";
import type { GameDeclaration } from "../../domain/src/index.js";
import type { VisitorPolicy } from "../../world-pack-sdk/src/index.js";
import type { Step } from "./play-actions.js";
import {
  diagnoses,
  hazards,
  individualOutcomes,
  type Scene,
  snapshot,
} from "./play-diagnostics.js";
import { ordinaryWin, passed, paths } from "./play-routes.js";
import type { Position } from "./play-world.js";

export function playerState({ document: { state }, seating }: Position) {
  return seating.map(({ persona, roles }, i) => {
    const body = state.visitors?.find((v) => v.personaId === persona);
    const held = state.entities.flatMap(({ heldBy, objectId }) =>
      heldBy?.kind === "persona" && heldBy.personaId === persona ? [objectId] : [],
    );
    for (const lift of state.lifts ?? [])
      if (lift.up && lift.bearers.some((b) => b.kind === "persona" && b.personaId === persona))
        held.push(lift.objectId);
    return { player: i + 1, persona, roles, spaceId: body?.spaceId ?? null, held };
  });
}

export interface Edge {
  seating?: Position["seating"];
  says?: string;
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

export interface Visit {
  party?: { start: string; body: string }[];
  players?: ReturnType<typeof playerState>;
  awarded: string[];
  elapsedMs: string;
  ending?: string;
  won: boolean;
  incoming: Edge[];
  deadEnd?: boolean;
}

/** Position zero precedes a variable opening, otherwise it follows seating. First incoming edges form a shortest-path tree. */
export function playReport(
  game: GameDeclaration,
  policy: VisitorPolicy,
  limit: number,
  goals: string[],
  initialAwards: string[],
) {
  const points = game.score?.points.map((p) => p.id) ?? [];
  const methods = new Map<Edge, ReturnType<typeof passed>>();
  const scenes: (Scene | undefined)[] = [];
  function observe(index: number, position: Position) {
    scenes[index] = snapshot(policy, position, game);
  }
  const visits: Visit[] = [];
  const edges: Edge[] = [];
  const blocked: { from: number; step: Step; reason: string }[] = [];
  function connect(
    edge: Edge,
    before?: Position,
    trial?: { position: Position; deedHappened: boolean },
  ) {
    // A missed trial can earn points without getting past an obstacle.
    if (before && trial?.deedHappened) {
      const ways = passed(policy, before, trial.position.document.state, edge);
      if (ways.length) methods.set(edge, ways);
    }
    edges.push(edge);
    visits[edge.to]!.incoming.push(edge);
  }
  function path(index: number) {
    const steps: Edge[] = [];
    while (index !== 0) {
      const edge = visits[index]!.incoming[0]!;
      steps.push(edge);
      index = edge.from;
    }
    return steps.reverse();
  }

  function route(index: number) {
    return path(index).map((edge) => edge.step);
  }

  function finish(complete: boolean, forced: (index: number) => boolean | null) {
    const outgoing = visits.map(() => [] as Edge[]);
    for (const edge of edges) outgoing[edge.from]!.push(edge);
    const labels = paths(visits, outgoing, methods, initialAwards, limit);
    const fair = game.tests?.length ? ordinaryWin(visits, outgoing) : undefined;
    const wins = new Set<number>();
    const reached = new Set<string>();
    for (const [index, visit] of visits.entries()) {
      if (visit.won && visit.ending !== undefined) {
        wins.add(index);
        reached.add(visit.ending);
      }
    }
    // A plain act can win by defaulting to fair. Show the first winning claim for
    // that same act when possible, without changing search depth or route order.
    function winningEdge(first: Edge) {
      if ("result" in first.step) return first;
      return (
        edges.find(({ from, to, step }) => {
          if (
            from !== first.from ||
            !visits[to]!.won ||
            visits[to]!.ending !== visits[first.to]!.ending ||
            !("result" in step)
          )
            return false;
          const { result, ...plain } = step;
          return isDeepStrictEqual(plain, first.step);
        }) ?? first
      );
    }
    const first = wins.values().next().value;
    const win =
      first === undefined || first === 0 ? undefined : winningEdge(visits[first]!.incoming[0]!);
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
      const earliest = targets.length ? edges[targets[0]!] : undefined;
      const target = earliest && kind === "win" ? winningEdge(earliest) : earliest;
      return {
        kind,
        goal,
        start,
        routes: labels.routes(kind, goal),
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
    // Reachability includes departures and arrivals. A rescue cannot rely
    // on either: the people in this position must have their own route.
    const survivors = new Set<number>();
    for (const [i, v] of visits.entries()) if (v.won) survivors.add(i);
    for (const at of survivors)
      for (const { from, step } of visits[at]!.incoming)
        if (step.kind !== "join" && step.kind !== "leave") survivors.add(from);
    function failureAt(index: number) {
      if (index < 0) return null;
      return {
        position: index,
        players: visits[index]!.players,
        walk: route(index),
        directions: path(index).map(
          ({ says, step }) => says ?? `Player ${step.player}: ${step.kind}`,
        ),
      };
    }
    const impossible = complete ? visits.findIndex((v, i) => v.party && !survivors.has(i)) : -1;
    const stranded = complete
      ? visits.findIndex((v, i) => v.players && v.players.length > 1 && !survivors.has(i))
      : -1;
    const unforced = complete ? visits.findIndex((v, i) => v.players && !forced(i)) : -1;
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
    const lost =
      stranded >= 0
        ? stranded
        : visits.findIndex((visit, index) =>
            complete && wins.size
              ? !wins.has(index)
              : !visit.won && (visit.ending !== undefined || !!visit.deadEnd),
          );
    return {
      ...(impossible >= 0 && {
        impossibleParty: {
          party: visits[impossible]!.party!,
          walk: route(impossible),
        },
      }),
      reached: [...reached],
      stranded: failureAt(stranded),
      unforced: failureAt(unforced),
      deaths,
      ...hazards(edges),
      ...individualOutcomes(scenes, visits, edges, route, complete),
      ...(fair !== undefined && {
        ordinary: { walkthrough: fair, canWin: fair ? true : complete ? false : null },
      }),
      ...(complete &&
        diagnoses(
          game,
          scenes,
          edges,
          outgoing,
          traps,
          closed,
          route,
          destinations.flatMap((g) => (g.kind === "point" && !g.attainable ? [g.goal] : [])),
        )),
      walkthrough: win ? [...route(win.from), win.step] : first === 0 ? [] : null,
      elapsedMs: first === undefined ? null : visits[win?.to ?? first]!.elapsedMs,
      loss: lost < 0 ? null : route(lost),
      lostEnding: lost < 0 ? null : (visits[lost]!.ending ?? null),
      routes: {
        complete: complete && labels.complete,
        checked: labels.checked,
        win: labels.win,
        goals: destinations,
        edges,
        blocked,
        ...(complete && { closed }),
      },
      ...(complete && { traps, unreachable: goals.filter((id) => !reached.has(id)) }),
    };
  }
  return { visits, observe, connect, blocked, finish };
}
