import type { GameDeclaration } from "../../domain/src/index.js";
import type { VisitorPolicy } from "../../world-pack-sdk/src/index.js";
import type { Edge } from "./play-report.js";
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
  return { people, things, facts };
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
