import { type ObjectId, sentenceName } from "@clockgrove/contracts";
import {
  amountKind,
  type Clash,
  findEntity,
  isBorne,
  type WorldBehaviorPolicy,
} from "@clockgrove/domain";
import {
  drawNamedRandomStream,
  restoreNamedRandomState,
  serializeNamedRandomState,
} from "../random.js";
import { amountDecision } from "./amounts.js";
import { ashUseDenial } from "./ash.js";
import { visitorDark } from "./light.js";
import type { VisitorMap } from "./map.js";
import { consentDenial } from "./owning.js";
import type { MobilityState, Visitor } from "./possessions.js";
import { visitorTargetDenial } from "./reach.js";
import { usesVisitorHandles, visitorHandle, visitorItemById } from "./things.js";

const refuse = (code: string, reason: string) => ({ ok: false, code, reason }) as const;
const unavailable = refuse("unavailable", "Choose two visible groups ready to clash here.");

type Side = Clash["left"];
type Order = Side["orders"][number];
type VisitorHere = Pick<Visitor, "personaId" | "spaceId" | "senses" | "asked">;

function handle(policy: VisitorMap, id: string) {
  const item = visitorItemById(policy, id);
  return item ? visitorHandle(policy, item) : id;
}
// Only a fully bound rule has a single choice. Other ids are canonical JSON tuples.
function choiceId(
  policy: VisitorMap,
  rule: Clash,
  left: string,
  right: string,
  a: Order,
  b: Order,
) {
  return rule.left.objectId &&
    rule.right.objectId &&
    rule.left.orders.length === 1 &&
    rule.right.orders.length === 1
    ? rule.id
    : JSON.stringify([rule.id, handle(policy, left), handle(policy, right), a.id, b.id]);
}

function selection(
  world: WorldBehaviorPolicy,
  policy: VisitorMap,
  current: MobilityState,
  id: string,
) {
  let tuple: unknown;
  if (id.startsWith("[")) {
    try {
      tuple = JSON.parse(id);
    } catch {
      return;
    }
    if (!Array.isArray(tuple) || tuple.length !== 5 || !tuple.every((v) => typeof v === "string"))
      return;
  }
  const keys: readonly string[] | undefined = Array.isArray(tuple) ? tuple : undefined;
  const rule = world.amounts?.clashes?.find((r) => r.id === (keys?.[0] ?? id));
  if (!rule) return;
  const resolve = (key: string) =>
    usesVisitorHandles(policy)
      ? current.state.entities.find((e) => handle(policy, e.objectId) === key)?.objectId
      : key;
  const left = keys ? resolve(keys[1]!) : rule.left.objectId;
  const right = keys ? resolve(keys[2]!) : rule.right.objectId;
  const a = keys ? rule.left.orders.find((o) => o.id === keys[3]) : rule.left.orders[0];
  const b = keys ? rule.right.orders.find((o) => o.id === keys[4]) : rule.right.orders[0];
  if (
    !left ||
    !right ||
    left === right ||
    !a ||
    !b ||
    choiceId(policy, rule, left, right, a, b) !== id
  )
    return;
  return { rule, left, right, a, b };
}

// Leave the full selection space available to direct commands.
const suggestionLimit = 64;

export function* clashChoices(
  world: WorldBehaviorPolicy,
  policy: VisitorMap,
  current: MobilityState,
  visitor: VisitorHere,
) {
  if (
    !world.amounts?.clashes?.length ||
    visitorDark(policy, visitor.spaceId, current.state, visitor.senses)
  )
    return;
  const local = current.state.entities.filter(
    (e) => e.spaceId === visitor.spaceId && e.resource?.quantity && !e.individual,
  );
  let remaining = suggestionLimit;
  for (const rule of world.amounts.clashes) {
    if (rule.spaceId && rule.spaceId !== visitor.spaceId) continue;
    const group = groupsFor(world, policy, current, visitor, rule);
    function* eligible(side: Side) {
      for (const entity of local) {
        if (side.objectId ? side.objectId !== entity.objectId : side.kind !== entity.resource?.kind)
          continue;
        const candidate = group(side, entity.objectId);
        if (candidate && !candidate.denied) yield candidate;
      }
    }
    const opponents = [];
    for (const right of eligible(rule.right)) {
      opponents.push(right);
      // One extra covers a group matching both selectors.
      if (opponents.length > remaining) break;
    }
    if (!opponents.length) continue;
    for (const left of eligible(rule.left))
      for (const right of opponents) {
        if (left.objectId === right.objectId) continue;
        for (const a of rule.left.orders)
          for (const b of rule.right.orders) {
            const fight = preview(
              policy,
              current,
              visitor,
              rule,
              ordered(left, a),
              ordered(right, b),
            );
            yield {
              id: choiceId(policy, rule, left.objectId, right.objectId, a, b),
              says: fight.says,
              left: left.objectId,
              right: right.objectId,
            };
            if (--remaining === 0) return;
          }
      }
  }
}
const clamp = (n: number) => Math.min(10, Math.max(0, n));

/** Check both sides before describing even the odds. The menu never draws. */
export function prepareClash(
  world: WorldBehaviorPolicy,
  policy: VisitorMap,
  current: MobilityState,
  visitor: Pick<Visitor, "personaId" | "spaceId" | "senses" | "asked">,
  id: string,
) {
  const selected = selection(world, policy, current, id);
  if (
    !selected ||
    (selected.rule.spaceId && selected.rule.spaceId !== visitor.spaceId) ||
    visitorDark(policy, visitor.spaceId, current.state, visitor.senses)
  )
    return unavailable;
  const { rule, a, b } = selected;
  const group = groupsFor(world, policy, current, visitor, rule);
  const left = group(rule.left, selected.left);
  const right = group(rule.right, selected.right);
  if (!left || !right) return unavailable;
  if (left.denied) return left.denied;
  if (right.denied) return right.denied;
  return preview(policy, current, visitor, rule, ordered(left, a), ordered(right, b));
}

function groupsFor(
  world: WorldBehaviorPolicy,
  policy: VisitorMap,
  current: MobilityState,
  visitor: VisitorHere,
  fight: Clash,
) {
  const { state, possessions } = current;
  const terrain = fight.terrain?.find((t) => t.spaceId === visitor.spaceId);
  return function group(side: Side, objectId: string) {
    const entity = findEntity(state.entities, objectId);
    const item = visitorItemById(policy, objectId);
    const battle = entity?.resource?.battle;
    if (
      !entity?.resource ||
      !amountKind(world, entity.resource.kind) ||
      (side.objectId ? side.objectId !== objectId : side.kind !== entity.resource.kind) ||
      entity.individual ||
      battle?.surrendered ||
      battle?.fledFrom === visitor.spaceId ||
      entity.resource.quantity < (side.wipeout && !entity.needs ? 1 : 2) ||
      entity.spaceId !== visitor.spaceId ||
      entity.containment?.containerId ||
      entity.heldBy ||
      possessions.some((p) => p.objectId === objectId) ||
      isBorne(state, entity.objectId) ||
      entity.useCondition?.broken ||
      entity.useCondition?.consumed ||
      !item ||
      visitorTargetDenial(
        policy,
        state,
        visitor.spaceId,
        objectId as ObjectId,
        visitor.senses && { personaId: visitor.personaId, senses: visitor.senses },
      )
    )
      return;
    const { kind, quantity } = entity.resource;
    const position = battle?.position?.spaceId === visitor.spaceId ? battle.position : undefined;
    const supplies = battle?.supplies ?? 0;
    const tiredness = battle?.tiredness ?? 0;
    const ground = position?.ground ?? terrain?.ground ?? 0;
    const cover = position?.cover ?? terrain?.cover ?? 0;
    const denied =
      ashUseDenial(state, objectId) ??
      (!(item.targetUses?.includes("strike") && item.visitorUses?.includes("strike"))
        ? refuse("no-harm", "Both groups must allow strikes.")
        : consentDenial(policy, state, visitor, [objectId]));
    return {
      objectId,
      kind,
      quantity,
      side,
      denied,
      ground,
      cover,
      tiredness,
      supplies,
      minimum: side.wipeout && !entity.needs ? 0 : 1,
      name: sentenceName(item),
    };
  };
}

type Candidate = NonNullable<ReturnType<ReturnType<typeof groupsFor>>>;
function ordered(group: Candidate, order: Order) {
  const force =
    BigInt(group.quantity) + BigInt(group.ground + group.supplies - group.tiredness + order.force);
  return {
    ...group,
    order,
    pressure: 1 + Number(force > 0n ? force / 5n : 0n),
    protection: group.cover + order.protection,
  };
}

type Group = ReturnType<typeof ordered>;
function preview(
  policy: VisitorMap,
  current: MobilityState,
  visitor: VisitorHere,
  fight: Clash,
  left: Group,
  right: Group,
) {
  const spaceId = visitor.spaceId;
  function loss(group: Group, pressure: number, extra: boolean) {
    const { objectId, kind, protection, order, side } = group;
    const quantity = Math.min(
      group.quantity - group.minimum,
      Math.max(1, pressure - protection) + Number(extra),
    );
    const remaining = group.quantity - quantity;
    const retreat = side.retreat && remaining <= side.retreat.atMost ? side.retreat : undefined;
    const outcome =
      remaining === 0 ? ("wipeout" as const) : (retreat?.outcome ?? ("stand" as const));
    const consequence = remaining === 0 ? side.wipeout : retreat;
    return {
      effect: consequence?.opponentSupplies ?? 0,
      record: { objectId, kind, quantity, pressure, protection, extra, order: order.id, outcome },
    };
  }
  function finish(group: Group, { record }: ReturnType<typeof loss>, bonus: number) {
    const { order } = group;
    const after = {
      tiredness: clamp(group.tiredness + order.tiredness),
      supplies: clamp(group.supplies + order.supplies + bonus),
      position: {
        spaceId,
        ground: clamp(group.ground + order.ground),
        cover: clamp(group.cover + order.cover),
      },
      ...(record.outcome === "flee" && { fledFrom: spaceId }),
      ...(record.outcome === "surrender" && { surrendered: true as const }),
    };
    return { ...record, after };
  }
  function resolve(l: Group, r: Group, first?: boolean) {
    const a = loss(l, r.pressure, first === true);
    const b = loss(r, l.pressure, first === false);
    return { id: fight.id, spaceId, left: finish(l, a, b.effect), right: finish(r, b, a.effect) };
  }
  const describe = ({ left: l, right: r }: ReturnType<typeof resolve>) =>
    `losses ${l.quantity} (${l.outcome}) and ${r.quantity} (${r.outcome})`;
  const says =
    `Clash ${left.name} (${left.order.id}) against ${right.name} (${right.order.id}). Permanent ` +
    (fight.chance
      ? `50% ${describe(resolve(left, right, true))}, 50% ${describe(resolve(left, right, false))}.`
      : `${describe(resolve(left, right))}. No chance draw.`);
  return {
    ok: true as const,
    says,
    commit(streams: string, explore?: (source: string, size: number, ordinary: number) => number) {
      const roll = fight.chance
        ? drawNamedRandomStream(restoreNamedRandomState(streams), "clash")
        : undefined;
      const seeded = roll && roll.draw.rawValue < 0n;
      const first = roll && explore ? explore("clash", 2, seeded ? 0 : 1) === 0 : seeded;
      const clash = resolve(left, right, first);
      return {
        ...amountDecision(current, { personaId: visitor.personaId, changes: [], clash }),
        receipt: {
          ...clash,
          left: { ...clash.left, objectId: handle(policy, left.objectId) },
          right: { ...clash.right, objectId: handle(policy, right.objectId) },
        },
        ...(roll && { randomState: serializeNamedRandomState(roll.randomState) }),
      };
    },
  };
}
