import { type ObjectId, sentenceName } from "@clockgrove/contracts";
import { amountKind, type Clash, isBorne, type WorldBehaviorPolicy } from "@clockgrove/domain";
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
import { visitorItemById } from "./things.js";

const refuse = (code: string, reason: string) => ({ ok: false, code, reason }) as const;
const unavailable = refuse("unavailable", "Choose two visible groups ready to clash here.");

/** Check both sides before describing even the odds. The menu never draws. */
export function prepareClash(
  world: WorldBehaviorPolicy,
  policy: VisitorMap,
  current: MobilityState,
  visitor: Pick<Visitor, "personaId" | "spaceId" | "senses" | "asked">,
  id: string,
) {
  const { state, possessions } = current;
  const fight = world.amounts?.clashes?.find((f) => f.id === id);
  if (
    !fight ||
    fight.spaceId !== visitor.spaceId ||
    visitorDark(policy, visitor.spaceId, state, visitor.senses)
  )
    return unavailable;
  function group({ objectId, ground, tiredness, supplies, orders, cover }: Clash["left"]) {
    const entity = state.entities.find((e) => e.objectId === objectId);
    const item = visitorItemById(policy, objectId);
    if (
      !entity?.resource ||
      !amountKind(world, entity.resource.kind) ||
      entity.resource.quantity < 2 ||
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
    // Compute in whole units even beside the safe integer ceiling.
    const force =
      BigInt(quantity) + BigInt(ground + supplies - tiredness + (orders === "charge" ? 5 : 0));
    return {
      objectId,
      kind,
      quantity,
      name: sentenceName(item),
      allowed: item.targetUses?.includes("strike") && item.visitorUses?.includes("strike"),
      pressure: 1 + Number(force > 0n ? force / 5n : 0n),
      protection: cover + (orders === "hold" ? 1 : 0),
    };
  }
  const left = group(fight.left),
    right = group(fight.right);
  if (!left || !right) return unavailable;
  const ash = ashUseDenial(state, left.objectId, right.objectId);
  if (ash) return ash;
  if (!left.allowed || !right.allowed) return refuse("no-harm", "Both groups must allow strikes.");
  const denied = consentDenial(policy, state, visitor, [left.objectId, right.objectId]);
  if (denied) return denied;

  const says =
    `Clash ${left.name} against ${right.name}. Both will permanently lose units. ` +
    (fight.chance
      ? "Each side has a 50% chance of one extra loss, down to one survivor."
      : "No chance draw.");
  function loss(side: NonNullable<typeof left>, pressure: number, extra: boolean) {
    const { objectId, kind, protection } = side;
    const quantity = Math.min(
      side.quantity - 1,
      Math.max(1, pressure - protection) + Number(extra),
    );
    return { objectId, kind, quantity, pressure, protection, extra };
  }
  return {
    ok: true as const,
    says,
    commit(streams: string, explore?: (source: string, size: number, ordinary: number) => number) {
      const roll = fight.chance
        ? drawNamedRandomStream(restoreNamedRandomState(streams), "clash")
        : undefined;
      const seeded = roll && roll.draw.rawValue < 0n;
      const first = roll && explore ? explore("clash", 2, seeded ? 0 : 1) === 0 : seeded;
      const clash = {
        id,
        spaceId: fight.spaceId,
        left: loss(left, right.pressure, first === true),
        right: loss(right, left.pressure, first === false),
      };
      return {
        ...amountDecision(current, { personaId: visitor.personaId, changes: [], clash }),
        ...(roll && { randomState: serializeNamedRandomState(roll.randomState) }),
      };
    },
  };
}
