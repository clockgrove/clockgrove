import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  type EffectiveOwner,
  guestLabel,
  type Holder,
  type OwnershipPolicy,
  ownerOf,
  owns,
  sameOwner,
  type WorldState,
  withheldFrom,
  withheldFromDoers,
} from "@clockgrove/domain";
import { screenedByCover } from "../world/pursuit.js";
import { visitorBodySenses } from "./body-senses.js";
import type { VisitorSenses } from "./knowledge.js";
import { visitorDark } from "./light.js";
import { capital, thingName } from "./loads.js";
import type { VisitorMap } from "./map.js";
import { containerOpen } from "./possessions.js";
import { visitorTargetDenial } from "./reach.js";
import { visitorItemById } from "./things.js";

/** The visitor who would do it, or the character `asked` who would do it for them. */
export interface Taker {
  readonly personaId: WorldPersonaId;
  readonly spaceId: SpaceId;
  readonly senses?: VisitorSenses;
  readonly asked?: { readonly by: WorldPersonaId };
  readonly resident?: boolean;
  /** All who do it together, when it is one act of several. */
  readonly together?: readonly Holder[];
}

/**
 * The visitor map with whose things are whose, for a world more than one player has been in. In a
 * world of one player nothing is asked of anyone, so the map says nothing of it.
 */
// package-export
export function withOwners<Map extends VisitorMap>(
  policy: Map,
  ownership: OwnershipPolicy | undefined,
  shared: boolean,
): Map {
  return shared ? { ...policy, ...(ownership && { ownership }), consent: true } : policy;
}

/**
 * Whoever does an act: all who do it together, else the visitor, or, when they asked a character, it
 * and the visitor both.
 */
const doers = ({ personaId, asked, together, resident }: Taker): readonly Holder[] =>
  together ??
  (resident
    ? [{ kind: "character", objectId: personaId as string as ObjectId }]
    : asked === undefined
      ? [{ kind: "persona", personaId }]
      : [
          { kind: "character", objectId: personaId as string as ObjectId },
          { kind: "persona", personaId: asked.by },
        ]);

/** Whether the visitor cannot tell `id` is there: it is unfound, or something shut holds it. */
function hidden(
  policy: VisitorMap,
  state: WorldState,
  { personaId: self, spaceId, senses, asked }: Taker,
  id: string,
): boolean {
  const personaId = asked?.by ?? self;
  const seen = senses && { personaId, senses };
  if (visitorTargetDenial(policy, state, spaceId, id as ObjectId, seen)) return true;
  const holderOf = (thingId: string) => {
    const at = state.entities.find(({ objectId }) => objectId === thingId)?.containment
      ?.containerId;
    return state.entities.find(({ objectId }) => objectId === at);
  };
  const passed = new Set([id]);
  let holder = holderOf(id);
  while (holder !== undefined && !passed.has(holder.objectId)) {
    if (!containerOpen(policy.mobility, holder)) return true;
    passed.add(holder.objectId);
    holder = holderOf(holder.objectId);
  }
  return false;
}

/** Whose it is, told only as far as the visitor could know them. */
// package-export
export function ownerInWords(
  policy: VisitorMap,
  state: WorldState,
  taker: Taker,
  owner: EffectiveOwner,
  nameVisiblePlayer = false,
): string {
  if (owner.kind === "side") return "a side in a game";
  if (owner.kind === "persona") {
    if (
      nameVisiblePlayer &&
      visitorBodySenses(policy).includes("sight") &&
      !visitorDark(policy, taker.spaceId, state, taker.senses)
    ) {
      const body = state.visitors?.find(
        (v) =>
          v.personaId === owner.personaId &&
          v.spaceId === taker.spaceId &&
          !v.steppedOut &&
          !screenedByCover(state, taker.spaceId, v.coverId),
      );
      if (body) return body.playerName ?? guestLabel(body.personaId) ?? "another player";
    }
    return "another player";
  }
  if (owner.kind === "household") return "a household here";
  return (nameVisiblePlayer &&
    !state.entities.some((t) => t.objectId === owner.objectId && t.spaceId === taker.spaceId)) ||
    hidden(policy, state, taker, owner.objectId)
    ? "someone else"
    : thingName(policy, owner.objectId);
}

const unseenProperty = {
  ok: false,
  code: "not-yours",
  reason:
    "Not all of that is yours to do as you like with, and whoever it belongs to has not said you may.",
} as const;

function visible(policy: VisitorMap, state: WorldState, taker: Taker, id: string) {
  return (
    !!visitorItemById(policy, id) &&
    visitorBodySenses(policy).includes("sight") &&
    !visitorDark(policy, taker.spaceId, state, taker.senses) &&
    state.entities.some((thing) => thing.objectId === id && thing.spaceId === taker.spaceId) &&
    !hidden(policy, state, taker, id)
  );
}

interface Losses {
  readonly affected: readonly string[];
  readonly falling?: readonly string[];
}

export function damageDenial(
  policy: VisitorMap,
  state: WorldState,
  taker: Taker,
  ids: Iterable<string>,
  falling: readonly string[],
) {
  const denied = consentDenial(policy, state, taker, ids, undefined, "damage");
  if (!denied) return;
  const names = falling
    .filter((id) => visible(policy, state, taker, id))
    .map((id) => thingName(policy, id));
  if (!names.length) return denied;
  return { ...denied, reason: `That would bring down ${names.join(", ")}. ${denied.reason}` };
}

/** Check every fire, but explain only losses predictable from visible flames.
 * An unseen second support must not disclose the fate of a visible load. */
export function fireDenial(
  policy: VisitorMap,
  state: WorldState,
  taker: Taker,
  project: (absent: readonly string[]) => Losses,
  igniting = false,
) {
  if (!policy.consent || !state.structure?.length || !state.elements) return;
  const parts = new Set(state.structure.map((p) => p.id));
  const { fuels, things } = state.elements;
  const burning = fuels
    .filter(
      ({ id, sealed, unburnable }) =>
        parts.has(id) &&
        things[id]?.heat === "burning" &&
        !things[id]?.ash &&
        !unburnable &&
        !sealed.includes("heat"),
    )
    .map(({ id }) => id);
  if (!igniting && !burning.length) return;
  const { affected, falling } = project(burning);
  const check = (ids: readonly string[], falls: readonly string[] | undefined) =>
    falls
      ? damageDenial(policy, state, taker, ids, falls)
      : consentDenial(policy, state, taker, ids, undefined, true);
  const denied = check(affected, falling);
  if (!denied) return;
  const seen = burning.filter((id) => visible(policy, state, taker, id));
  if (seen.length === burning.length) return denied;
  const foreseeable = project(seen);
  const known = new Set(foreseeable.affected);
  return (
    check(
      affected.filter((id) => known.has(id)),
      falling?.filter((id) => foreseeable.falling?.includes(id)),
    ) ?? unseenProperty
  );
}

/**
 * Refuses to harm any of `ids` that is another's without their yes: what every act that takes, locks
 * away, breaks, forces or uses up a thing asks first ([ownership](../../../domain/docs/ownership.md)).
 * When a character does it for a visitor both need that yes, as all do who lift a thing together, and
 * one of them being the owner is one.
 * What goes to its own owner is no harm, and what the visitor cannot see is neither named nor placed.
 */
// package-export
export function consentDenial(
  policy: VisitorMap,
  state: WorldState,
  taker: Taker,
  ids: Iterable<string>,
  /** Whoever it would go to, or the thing it would go into. */
  to?: Holder | string,
  nameVisiblePlayer: boolean | "damage" = false,
) {
  if (policy.consent === undefined) return undefined;
  const { ownership } = policy;
  const receiver =
    typeof to === "string" ? (ownerOf(state, ownership, to)?.owner ?? undefined) : to;
  const acting = doers(taker);
  let withheld = false;
  for (const id of ids) {
    const theirs = withheldFromDoers(state, ownership, id, acting, policy.gameActor);
    if (theirs === undefined) continue;
    const { owner } = theirs;
    if (receiver !== undefined) {
      if (receiver.kind === "household" || receiver.kind === "side") {
        if (sameOwner(owner, receiver)) continue;
      } else if (owns(state, ownership, owner, receiver)) continue;
    }
    if (nameVisiblePlayer ? !visible(policy, state, taker, id) : hidden(policy, state, taker, id)) {
      if (!nameVisiblePlayer) return unseenProperty;
      withheld = true;
      continue;
    }
    const guidance =
      nameVisiblePlayer === "damage" && owner.kind === "persona"
        ? "Ask them to use own-allow for you on this thing."
        : "You could ask them first.";
    const whose = ownerInWords(policy, state, taker, owner, !!nameVisiblePlayer);
    return {
      ok: false,
      code: "not-yours",
      reason: `${capital(thingName(policy, id))} belongs to ${whose}, who has not said you may. ${guidance}`,
    } as const;
  }
  return withheld ? unseenProperty : undefined;
}

/**
 * Whether `from` may not trade the thing away to `to`: it is a third's, who has not said they may, or
 * a side's, whose members use its things and cannot pass on its title.
 */
export function keptFromTrade(
  policy: Pick<VisitorMap, "consent" | "ownership" | "gameActor"> | undefined,
  state: WorldState,
  id: string,
  from: Holder,
  to: Holder,
): boolean {
  if (policy?.consent === undefined) return false;
  const owner = ownerOf(state, policy.ownership, id)?.owner;
  if (owner?.kind === "side") return !owns(state, policy.ownership, owner, to);
  const theirs = withheldFrom(state, policy.ownership, id, from, policy.gameActor);
  return theirs !== undefined && !owns(state, policy.ownership, theirs.owner, to);
}
