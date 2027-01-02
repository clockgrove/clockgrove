import { decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import {
  amountKind,
  FACT_SIZES,
  materialSurface,
  ownerOf,
  type WorldEntity,
  type WorldState,
  withResourceQuantity,
  wornBy,
} from "@clockgrove/domain";
import { authoredStep, conditionValue, PIECE_ARCHETYPE, piecesOf } from "../breakage.js";
import { isAsh, residueMass } from "./ash.js";
import {
  amountMass,
  type CarryingFact,
  type CarryingMap,
  isAmount,
  visitorFact,
  visitorFactRecord,
} from "./loads.js";
import { nameReading, visitorItemById } from "./things.js";

/** A thing's own mass without what it holds; of an amount, the mass of one unit. */
function massOf(policy: CarryingMap, thing: WorldEntity) {
  const { damage, objectId, physics, resource } = thing;
  const unit = isAmount(policy, thing) && amountKind(policy, resource!.kind)?.mass;
  const grams = damage?.mass ?? (unit || (visitorFact(policy, objectId, "mass") ?? physics?.mass));
  return typeof grams === "number" && Number.isSafeInteger(grams) && grams > 0 ? grams : 0;
}

/** What a thing's stores of a declared kind weigh, when it is not those units itself. */
export function storedMass(policy: CarryingMap, thing: WorldEntity) {
  return isAmount(policy, thing) ? 0 : amountMass(policy, thing);
}

/** A thing's mass as a load: every unit of an amount, or its own mass and its stores'. */
export function loadOf(policy: CarryingMap, state: WorldState, thing: WorldEntity) {
  if (isAsh(state, thing.objectId))
    return residueMass(thing, visitorFact(policy, thing.objectId, "mass"));
  return intactLoad(policy, thing);
}

function intactLoad(policy: CarryingMap, thing: WorldEntity) {
  const mass = massOf(policy, thing);
  return isAmount(policy, thing)
    ? mass * thing.resource!.quantity
    : mass + storedMass(policy, thing);
}

/** Whether a thing is more than one unit, of which a blow meets one. */
export const isGroup = (policy: CarryingMap, thing: WorldEntity) =>
  isAmount(policy, thing) && thing.resource!.quantity > 1;

/** One unit out of a group, lying loose beside it; what it is worn by stays the group's. */
export function oneOf(policy: CarryingMap, group: WorldEntity, objectId: ObjectId): WorldEntity {
  const { archetypeId, ownership, partOf, pose, resource, spaceId } = group;
  const { mass, material } = substance(policy, group)!;
  const damage = wornBy(group);
  return {
    objectId,
    archetypeId,
    spaceId,
    pose,
    containment: { kind: "object", capacity: 1 },
    resource: { kind: resource!.kind, quantity: 1 },
    made: true,
    partOf: partOf ?? group.objectId,
    physics: { shape: "box", movable: true, breakable: true, ...group.physics, mass, material },
    ...(damage && { damage }),
    ...(ownership && { ownership }),
  };
}

/** The group once `oneOf` it is gone. */
export const fewer = (group: WorldEntity): WorldEntity => ({
  ...group,
  resource: withResourceQuantity(group.resource!, group.resource!.quantity - 1),
});

/** The made thing that all its pieces are again once `mended` together. */
export function madeWhole(policy: CarryingMap, piece: WorldEntity, cause: string): WorldEntity {
  const { objectId, archetypeId, individual, partOf, physics, mass, resource } =
    piece.damage!.piece!.whole!;
  const { containment, heldBy, ownership, pose, spaceId } = piece;
  const thing: WorldEntity = {
    objectId: decodeOpaqueId(objectId, "ObjectId"),
    archetypeId,
    spaceId,
    pose,
    resource,
    made: true,
    ...(individual && { individual }),
    ...(physics && { physics }),
    ...(partOf && { partOf: decodeOpaqueId(partOf, "ObjectId") }),
    ...(containment && { containment }),
    ...(heldBy && { heldBy }),
    ...(ownership && { ownership }),
  };
  const damage = { cause, step: "whole", mended: true } as const;
  // Its weight is told apart only where an earlier mend had changed it.
  return { ...thing, damage: { ...damage, ...(intactLoad(policy, thing) !== mass && { mass }) } };
}

/** A live repair replaces the starting condition. A later mark can only worsen it. */
function injuryStep(thing: WorldEntity, initial: unknown) {
  const physical = thing.damage?.step ?? authoredStep(initial);
  return physical === "whole" && thing.useCondition?.mark ? "marked" : physical;
}

/** Suggestions must not disclose a hidden property by what a thing can do.
 * Direct attempts still use the full substance, even after a private lift reading. */
// package-export
export function canOfferMatter(policy: CarryingMap, thing: WorldEntity) {
  const { objectId, partOf } = thing;
  return (
    !policy.secretElements?.has(objectId) &&
    !offerFacts.some((fact) => visitorFactRecord(policy, objectId, fact)?.secret) &&
    !(partOf && visitorFactRecord(policy, partOf, "material")?.secret)
  );
}

/** A thing's matter: one unit's, or with `all` that of every unit together. */
// package-export
export function substance(policy: CarryingMap, thing: WorldEntity, all = false) {
  const { objectId: id, damage, individual, made, physics, resource } = thing;
  const amount = isAmount(policy, thing);
  const mass = massOf(policy, thing) * (all && amount ? resource!.quantity : 1);
  const material = visitorFact(policy, id, "material") ?? physics?.material;
  if (!mass || typeof material !== "string") return;
  const group = isGroup(policy, thing);
  const kind = (group || (amount && made)) && amountKind(policy, resource!.kind);
  const unit =
    damage?.piece?.name ?? individual?.name ?? (kind && (all && group ? kind.many : kind.one));
  const item = unit ? undefined : visitorItemById(policy, id);
  const name = unit || item?.name || "thing";
  const size = damage?.piece?.size ?? FACT_SIZES.find((s) => s === visitorFact(policy, id, "size"));
  const step = injuryStep(thing, visitorFact(policy, id, "condition"));
  return { id, name, ...(item && nameReading(item)), mass, material, step, ...(size && { size }) };
}

/** A visible crack supersedes the mark without hiding other changes such as opening. */
export function visibleInjury(policy: CarryingMap, thing: WorldEntity, reveal = false) {
  const condition = thing.useCondition;
  if (!condition?.mark || condition.broken) return { condition };
  const fact = visitorFactRecord(policy, thing.objectId, "condition");
  if (fact?.secret && !reveal) return { condition };
  const step = injuryStep(thing, fact?.value);
  if (step !== "cracked" && step !== "broken") return { condition };
  const { mark: _, ...rest } = condition;
  return { condition: rest, injury: conditionValue(step, !!thing.damage?.mended) };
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
const offerFacts = [...facts, "food", "feeds", "serves"] as const;

/** The pieces `thing` breaks into; `holder` is the group it was one of, or itself. */
export function fragments(
  policy: CarryingMap,
  state: WorldState,
  thing: WorldEntity,
  holder: WorldEntity,
  cause: string,
  taken: ReadonlySet<string>,
) {
  const matter = substance(policy, thing, true)!;
  const { archetypeId, individual, made, objectId, partOf, physics, resource } = thing;
  const amount = isAmount(policy, thing);
  const whole =
    thing.damage?.piece?.whole ??
    (amount && made
      ? {
          objectId,
          archetypeId,
          resource: { kind: resource!.kind, quantity: resource!.quantity },
          mass: matter.mass,
          ...(partOf && { partOf }),
          ...(individual && { individual }),
          ...(physics && { physics }),
        }
      : undefined);
  const depth = thing.damage?.piece?.depth ?? 0;
  // A previous piece disappears when broken. Keep the original holding reachable.
  const origin = thing.damage?.piece?.origin ?? thing.damage?.piece?.from ?? thing.partOf;
  const inherited = ownerOf({ entities: state.entities }, policy.ownership, holder.objectId);
  const secret = facts.filter(
    (f) =>
      thing.damage?.piece?.secret.includes(f) ||
      visitorFactRecord(policy, holder.objectId, f)?.secret,
  );
  const surface = materialSurface(matter.material, policy.amounts);
  return piecesOf(matter, depth, taken, policy.amounts).map(
    ({ id, mass, material, ...piece }, index): WorldEntity => ({
      objectId: decodeOpaqueId(id, "ObjectId"),
      archetypeId: PIECE_ARCHETYPE,
      spaceId: thing.spaceId,
      pose: thing.pose,
      containment: { kind: "object", capacity: 1 },
      physics: {
        mass,
        material,
        shape: "box",
        movable: true,
        breakable: !piece.heap,
        ...(surface && { surface }),
      },
      damage: {
        cause,
        piece: {
          ...piece,
          from: thing.objectId,
          ...(origin && { origin }),
          depth: depth + 1,
          secret,
          ...(whole && { whole }),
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
      // What it held stays; what it was is gone.
      ...(index === 0 && resource && !amount && { resource }),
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
            ? conditionValue(matter.step, !!mended)
            : undefined
          : piece || (fact === "mass" && damage.mass !== undefined && !isAmount(policy, thing))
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
