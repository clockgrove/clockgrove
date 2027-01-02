import type { GameDeclaration } from "../../domain/src/index.js";
import { playerTiredness } from "../../kernel/src/visitor/know-how.js";
import type { VisitorPolicy } from "../../world-pack-sdk/src/index.js";
import type { Edge, Visit } from "./play-report.js";
import { latch } from "./play-routes.js";
import type { Position } from "./play-world.js";

export function snapshot(policy: VisitorPolicy, position: Position, game: GameDeclaration) {
  const { state } = position.document;
  const people = (state.visitors ?? []).map(({ personaId, spaceId }) => ({
    personaId: String(personaId),
    spaceId,
    holding: state.entities.flatMap((e) =>
      e.heldBy?.kind === "persona" && e.heldBy.personaId === personaId ? [e.objectId] : [],
    ),
  }));
  for (const { actorId } of game.turns?.characters ?? []) {
    const actor = state.entities.find((e) => e.objectId === actorId);
    if (actor)
      people.push({
        personaId: actorId,
        spaceId: actor.spaceId,
        holding: state.entities.flatMap((e) =>
          e.heldBy?.kind === "character" && e.heldBy.objectId === actorId ? [e.objectId] : [],
        ),
      });
  }
  const things = state.entities.map(
    ({ objectId, spaceId, heldBy, containment, burning, lifecycle, useCondition, resource }) => ({
      objectId,
      spaceId,
      heldBy: heldBy ?? null,
      inside: containment?.containerId ?? null,
      burning: !!burning,
      lifecycle: lifecycle?.status ?? null,
      condition: useCondition ?? null,
      quantity: resource?.quantity ?? null,
    }),
  );
  const facts = [
    ...people.flatMap((p) => [
      `${p.personaId} in ${p.spaceId}`,
      ...p.holding.map((id) => `${p.personaId} holding ${id}`),
    ]),
    ...things.flatMap((t) => [
      ...(!t.heldBy ? [`${t.objectId} in ${t.inside ?? t.spaceId}`] : []),
      ...(t.condition ? [t.objectId + " " + JSON.stringify(t.condition)] : []),
      ...(t.quantity !== null ? [t.objectId + " quantity " + t.quantity] : []),
      ...(t.burning ? [`${t.objectId} burning`] : []),
      ...(t.lifecycle ? [`${t.objectId} ${t.lifecycle}`] : []),
    ]),
    ...(state.fastenings?.braces ?? []).map(
      (b) => b.objectId + " bracing " + b.spaceId + "/" + b.exit,
    ),
    ...(policy.fastenings ?? []).map((item) => `${item.id} ${latch(state, item)}`),
  ];
  const end = state.games?.ended.find((e) => e.game === game.id);
  const winners = end?.players
    .filter((p) => p.result === "win" && p.principalId !== "game-character")
    .map((p) => String(p.personaId));
  const work = new Map<string, bigint>();

  for (const body of state.visitors ?? []) {
    if (!body.tiredUntil || !body.spaceId) continue;
    const tiredness = playerTiredness(policy, state, {
      kind: "persona",
      personaId: body.personaId,
    });
    if (!tiredness) continue;
    const { limit, restMs } = tiredness;
    // Work resumes as soon as one slot is free, before full recovery.
    const free = body.tiredUntil - BigInt(limit - 1) * BigInt(restMs);
    if (free > state.simulationTime) work.set(body.personaId, free);
  }
  return { people, things, facts, winners, work, time: state.simulationTime };
}

function ahead(outgoing: Edge[][], starts: number[]) {
  const seen = new Set(starts);
  for (const at of seen) for (const edge of outgoing[at]!) seen.add(edge.to);
  return seen;
}

export function hazards(edges: Edge[]) {
  const counts = new Map<string, number>();
  const recoveries = new Set<number>();
  for (const { step, fatalFor, death, to } of edges) {
    if (fatalFor) {
      const act = step.kind === "offer" ? step.act.kind : step.kind;
      counts.set(act, (counts.get(act) ?? 0) + 1);
    }
    if (death === "setback") recoveries.add(to);
  }
  return { fatalByAct: Object.fromEntries(counts), setbackPositions: recoveries.size };
}

export type Scene = ReturnType<typeof snapshot>;
export function diagnoses(
  game: GameDeclaration,
  scenes: (Scene | undefined)[],
  edges: Edge[],
  outgoing: Edge[][],
  traps: { edge: number }[],
  closed: { edge: number; kind: string; goal: string }[],
  route: (index: number) => Edge["step"][],
  missing: string[],
) {
  const seen = new Set<string>();
  const deadEnds = traps.flatMap(({ edge }) => {
    const { from, to, spaceId, step } = edges[edge]!;
    const { outcomes, ...act } = step;
    if ("result" in act) delete act.result;
    const key = JSON.stringify([spaceId, act]);
    if (seen.has(key)) return [];
    seen.add(key);
    const after = scenes[to]!;
    const possible = new Set<string>();
    for (const at of ahead(outgoing, [to]))
      for (const fact of scenes[at]?.facts ?? []) possible.add(fact);
    const lasting = scenes[from]?.facts.filter((f) => !possible.has(f)) ?? [];
    const lost = closed.flatMap((c) => (c.edge === edge ? [{ kind: c.kind, goal: c.goal }] : []));
    return [
      {
        edge,
        spaceId,
        step,
        walkthrough: [...route(from), step],
        people: after.people,
        things: after.things,
        lasting,
        lost,
        words: [
          ...lasting.map((f) => "No return to " + f + "."),
          ...lost.map((g) => "Lost " + g.kind + " " + g.goal + "."),
        ].join(" "),
      },
    ];
  });
  const missingPoints = (game.score?.points ?? []).flatMap((p) =>
    missing.includes(p.id) ? [{ goal: p.id, requires: p.when }] : [],
  );
  return { deadEnds, missingPoints };
}

// A rescue must work with the current party. A departure and a fresh start
// at the entrance cannot rescue a player from a one-way passage.
export function individualOutcomes(
  scenes: (Scene | undefined)[],
  visits: Visit[],
  edges: Edge[],
  route: (index: number) => Edge["step"][],
  complete: boolean,
) {
  const playerTraps = [];
  const holds = [];
  const seats = visits.find((v) => v.players)?.players?.length ?? 0;
  const winningSeats = Array.from({ length: seats }, (_, seat) => {
    const wins = new Set<number>();
    if (complete && seats > 1) {
      for (const [i, visit] of visits.entries()) {
        const p = visit.players?.[seat];
        if (p?.spaceId && scenes[i]?.winners?.includes(p.persona)) wins.add(i);
      }
      for (const i of wins)
        for (const { from, step } of visits[i]!.incoming)
          if (step.kind !== "join" && step.kind !== "leave") wins.add(from);
    }
    return wins;
  });
  for (const [seat, wins] of winningSeats.entries()) {
    const canMove = new Set<number>();
    const release = new Map<number, { acts: number; durationMs: bigint }>();
    if (complete) {
      for (const { from, to, step } of edges) {
        if (step.kind === "leave" || step.kind === "join" || step.kind === "setup") continue;
        if (visits[from]!.players?.[seat]?.spaceId !== visits[to]!.players?.[seat]?.spaceId)
          canMove.add(from);
      }
      // Multi-source breadth-first distances to the next available move.
      for (const i of canMove) release.set(i, { acts: 0, durationMs: 0n });
      for (const [i, distance] of release)
        for (const { from, step, durationMs } of visits[i]!.incoming) {
          if (step.kind === "leave" || step.kind === "join" || release.has(from)) continue;
          release.set(from, {
            acts: distance.acts + 1,
            durationMs: distance.durationMs + BigInt(durationMs),
          });
        }
    }
    for (const [edge, { from, to, step }] of edges.entries()) {
      const player = visits[to]!.players?.[seat];
      const before = scenes[from];
      const after = scenes[to];
      if (!player?.spaceId || !before || !after || visits[to]!.ending !== undefined) continue;
      const { persona } = player;
      const witness = { edge, player: seat + 1, persona, step };
      const free = after.work.get(persona);
      if (free && free !== before.work.get(persona))
        holds.push({ ...witness, kind: "work", durationMs: String(free - after.time) });
      if (!complete) continue;
      const recovery = release.get(to);
      if (canMove.has(from) && recovery?.acts)
        holds.push({
          ...witness,
          kind: "movement",
          acts: recovery.acts,
          durationMs: String(recovery.durationMs),
        });
      const lostWin = wins.has(from) && !wins.has(to);
      const confined = canMove.has(from) && !recovery;
      if (!lostWin && !confined) continue;
      const friends = winningSeats.flatMap((reachable, i) =>
        i !== seat && reachable.has(to) ? [i + 1] : [],
      );
      if (!friends.length) continue;
      playerTraps.push({
        ...witness,
        friends,
        lostWin,
        confined,
        walkthrough: [...route(from), step],
        removed: before.facts.filter((fact) => !after.facts.includes(fact)),
        added: after.facts.filter((fact) => !before.facts.includes(fact)),
        lasting: "rest of game",
      });
    }
  }
  return { holds, ...(complete && { playerTraps }) };
}
