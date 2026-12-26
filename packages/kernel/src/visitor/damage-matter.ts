import { decodeOpaqueId } from "@clockgrove/contracts";
import { FACT_SIZES, ownerOf, type WorldEntity, type WorldState } from "@clockgrove/domain";
import { authoredStep, conditionValue, PIECE_ARCHETYPE, piecesOf } from "../breakage.js";
import { type CarryingFact, type CarryingMap, visitorFact, visitorFactRecord } from "./loads.js";
import { visitorItemById } from "./things.js";

export function massOf(policy: CarryingMap, thing: WorldEntity) {
  const grams =
    thing.damage?.mass ?? visitorFact(policy, thing.objectId, "mass") ?? thing.physics?.mass;
  return typeof grams === "number" && Number.isSafeInteger(grams) && grams > 0 ? grams : 0;
}

export function substance(policy: CarryingMap, thing: WorldEntity) {
  const { objectId: id, damage, physics, useCondition } = thing;
  const mass = massOf(policy, thing);
  const material = visitorFact(policy, id, "material") ?? physics?.material;
  if (!mass || typeof material !== "string") return;
  const name = damage?.piece?.name ?? visitorItemById(policy, id)?.name ?? "thing";
  const size = damage?.piece?.size ?? FACT_SIZES.find((s) => s === visitorFact(policy, id, "size"));
  const step =
    damage?.step ??
    (useCondition?.mark ? "marked" : authoredStep(visitorFact(policy, id, "condition")));
  return { id, name, mass, material, step, ...(size && { size }) };
}

export function sealed(policy: CarryingMap, id: string, fact: string) {
  const record: (CarryingFact & { readonly status?: string }) | undefined = visitorFactRecord(
    policy,
    id,
    fact,
  );
  return record?.status === "sealed";
}

const facts = ["size", "mass", "material", "condition"] as const;

export function fragments(
  policy: CarryingMap,
  state: WorldState,
  thing: WorldEntity,
  cause: string,
  taken: ReadonlySet<string>,
) {
  const matter = substance(policy, thing)!;
  const depth = thing.damage?.piece?.depth ?? 0;
  // A previous piece disappears when broken. Keep the original holding reachable.
  const origin = thing.damage?.piece?.origin ?? thing.damage?.piece?.from ?? thing.partOf;
  const inherited = ownerOf({ entities: state.entities }, policy.ownership, thing.objectId);
  const secret = facts.filter(
    (f) =>
      thing.damage?.piece?.secret.includes(f) ||
      visitorFactRecord(policy, thing.objectId, f)?.secret,
  );
  return piecesOf(matter, depth, taken).map(
    ({ id, mass, material, ...piece }, index): WorldEntity => ({
      objectId: decodeOpaqueId(id, "ObjectId"),
      archetypeId: PIECE_ARCHETYPE,
      spaceId: thing.spaceId,
      pose: thing.pose,
      containment: { kind: "object", capacity: 1 },
      physics: { mass, material, shape: "box", movable: true, breakable: !piece.heap },
      damage: {
        cause,
        piece: {
          ...piece,
          from: thing.objectId,
          ...(origin && { origin }),
          depth: depth + 1,
          secret,
        },
      },
      ...(inherited &&
        inherited.owner?.kind !== "side" && {
          ownership: {
            owner: inherited.owner,
            by: "made",
            since: state.simulationTime,
            ...(inherited.allows && { allows: inherited.allows }),
          },
        }),
      ...(index === 0 && thing.resource && { resource: thing.resource }),
    }),
  );
}

/** Overlay current conditions and pieces on a fresh map, after naming amounts. */
// package-export
export function withDamage<Map extends CarryingMap>(
  policy: Map,
  state: Pick<WorldState, "entities">,
): Map {
  const live: CarryingFact[] = [];
  const items = [];
  for (const thing of state.entities) {
    const { damage, objectId: subject } = thing;
    if (!damage) continue;
    const { piece, step, mended } = damage;
    if (piece) items.push({ id: subject, name: piece.name, description: piece.description });
    const matter = substance(policy, thing);
    if (!matter) continue;
    for (const fact of facts) {
      const value =
        fact === "condition"
          ? step || piece
            ? conditionValue(step ?? "whole", !!mended)
            : undefined
          : piece || (fact === "mass" && damage.mass !== undefined)
            ? matter[fact]
            : undefined;
      if (value === undefined) continue;
      const original = visitorFactRecord(policy, subject, fact);
      live.push({
        ...original,
        subject,
        fact,
        value,
        ...(piece?.secret.includes(fact) && { secret: true }),
      });
    }
  }
  if (!live.length && !items.length) return policy;
  const changed = new Map<string, Set<string>>();
  for (const { subject, fact } of live) {
    const names = changed.get(subject) ?? new Set<string>();
    names.add(fact);
    changed.set(subject, names);
  }
  return {
    ...policy,
    heaps: [...(policy.heaps ?? []), ...items],
    facts: [...live, ...(policy.facts ?? []).filter((f) => !changed.get(f.subject)?.has(f.fact))],
  };
}
