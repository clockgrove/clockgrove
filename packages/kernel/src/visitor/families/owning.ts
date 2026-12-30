import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  applyOwningFact,
  claimOn,
  claimTerm,
  type Holder,
  hasCharacter,
  holderKey,
  isBorne,
  isCharacter,
  MAX_ALLOWED,
  type OwnershipPolicy,
  type OwningFact,
  ownerOf,
  passTo,
  sameOwner,
  type WorldState,
} from "@clockgrove/domain";
import type { VisitorFamily } from "../family.js";
import { knownByFeel, type VisitorSenses } from "../knowledge.js";
import { visitorDark } from "../light.js";
import { capital, thingName } from "../loads.js";
import type { VisitorMap } from "../map.js";
import { ownerInWords } from "../owning.js";
import type { MobilityState } from "../possessions.js";
import { visitorInView, visitorTargetDenial } from "../reach.js";
import { enterable } from "../rooms.js";
import { visitorItemById } from "../things.js";

/** What a visitor does about whose a thing is ([ownership](../../../../domain/docs/ownership.md)). */
export type VisitorOwningAction =
  | { readonly kind: "own-claim"; readonly objectId: string }
  | { readonly kind: "own-keep"; readonly objectId: string }
  | { readonly kind: "own-release"; readonly objectId: string }
  | {
      /** Their yes to someone, a visitor or a character, to do as they like with it, or its end. */
      readonly kind: "own-allow" | "own-disallow";
      readonly objectId: string;
      readonly to: string;
    };

export type VisitorOwningDecision =
  | { readonly ok: true; readonly fact: OwningFact; readonly state: WorldState }
  | { readonly ok: false; readonly code: string; readonly reason: string };

const refuse = (code: string, reason: string) => ({ ok: false, code, reason }) as const;

/**
 * Decides one act on whose a thing is. A visitor claims only what is within reach and is
 * nobody's: what the pack keeps common stays so. It reads no clock and no random stream.
 */
export function decideVisitorOwning(
  ownership: OwnershipPolicy | undefined,
  policy: VisitorMap,
  { state, possessions }: MobilityState,
  visitor: {
    readonly personaId: WorldPersonaId;
    readonly spaceId: SpaceId;
    readonly senses: VisitorSenses;
    readonly presentPersonas: readonly WorldPersonaId[];
  },
  action: VisitorOwningAction,
): VisitorOwningDecision {
  const { personaId, spaceId, senses, presentPersonas } = visitor;
  const objectId = action.objectId as ObjectId;
  const seen = { personaId, senses };
  const unseen = visitorTargetDenial(policy, state, spaceId, objectId, seen);
  if (unseen) return unseen;
  const thing = state.entities.find((entity) => entity.objectId === objectId);
  if (thing === undefined || hasCharacter(thing))
    return refuse("target-unreachable", "Choose a thing here.");
  if (action.kind === "own-claim") {
    const item = visitorItemById(policy, objectId);
    const holder = possessions.find((p) => p.objectId === objectId)?.holder;
    const held = holder?.kind === "persona" && holder.personaId === personaId;
    // Check reach before naming an owner. Offers try every thing, so walk the container
    // tree only when the target has a parent.
    if (
      !item ||
      !enterable(policy, spaceId) ||
      thing.spaceId !== spaceId ||
      (thing.lifecycle && thing.lifecycle.status !== "active") ||
      (holder && !held) ||
      isBorne(state, objectId) ||
      (!held && !knownByFeel(visitor, item) && visitorDark(policy, spaceId, state, senses)) ||
      (thing.containment?.containerId &&
        !visitorInView(policy, { state, possessions }, visitor, spaceId)?.has(objectId))
    )
      return refuse(
        "target-unreachable",
        "Choose a thing within reach that nobody else is holding.",
      );
  }
  const me = { kind: "persona", personaId } as const;
  // Tending renews the personal claim without granting use of the side's property.
  const found = ownerOf(
    action.kind === "own-keep" ? { entities: state.entities } : state,
    ownership,
    objectId,
  );
  const mine = found?.on === objectId && sameOwner(found.owner, me);
  const name = thingName(policy, objectId);
  const decided = (fact: OwningFact) =>
    ({ ok: true, fact, state: applyOwningFact(state, fact) }) as const;
  if (action.kind === "own-claim") {
    if (mine) return refuse("already-yours", `${capital(name)} is yours already.`);
    if (found?.owner) {
      const whose = ownerInWords(policy, state, visitor, found.owner);
      return refuse("not-yours", `${capital(name)} belongs to ${whose}.`);
    }
    if (found?.by === "pack")
      return refuse("policy-denied", `${capital(name)} is for everyone here, and stays so.`);
    const pass = passTo(state, ownership, objectId, me, "claim");
    return decided({ action: "own-pass", personaId, ...pass });
  }
  // Only what someone made or claimed, or the pack gave them, is theirs to say this of.
  if (!mine) return refuse("not-yours", `${capital(name)} is not yours.`);
  if (action.kind === "own-release") {
    const pass = passTo(state, ownership, objectId, null, "release");
    return decided({ action: "own-pass", personaId, ...pass });
  }
  if (action.kind === "own-keep") {
    const term = claimTerm(ownership?.claims, "keep");
    if (term === undefined || claimOn(state, "thing", objectId) === undefined)
      return refuse("no-need", `${capital(name)} stays yours without tending.`);
    return decided({ action: "own-keep", personaId, objectId, term });
  }
  const allowed = action.kind === "own-allow";
  const { allows = [] } = found;
  const to = partyOf(state, action.to);
  const known = allows.find((one) => holderKey(one) === holderKey(to));
  if (!allowed)
    return known
      ? decided({ action: "own-allow", personaId, objectId, owner: me, to: known, allowed })
      : refuse("not-allowed", "You have not said yes to them.");
  if (known) return refuse("already-allowed", "You have said yes to them already.");
  if (sameOwner(to, me)) return refuse("already-yours", `${capital(name)} is yours already.`);
  const here =
    to.kind === "persona"
      ? presentPersonas.includes(to.personaId)
      : !visitorTargetDenial(policy, state, spaceId, to.objectId, seen);
  if (!here) return refuse("unknown-party", "Nobody of that name is here.");
  if (allows.length >= MAX_ALLOWED)
    return refuse("too-many", "You have said yes to as many as you may.");
  return decided({ action: "own-allow", personaId, objectId, owner: me, to, allowed });
}

/** Whoever an id names: a character of the world, else the visitor who uses that persona. */
function partyOf(state: WorldState, id: string): Holder {
  const entity = state.entities.find(({ objectId }) => objectId === id);
  return isCharacter(entity)
    ? { kind: "character", objectId: id as ObjectId }
    : { kind: "persona", personaId: id as WorldPersonaId };
}

declare module "../family.js" {
  interface VisitorFamilies {
    owning: true;
  }
}

export const owningFamily: VisitorFamily<"owning"> = {
  id: "owning",
  lengths: {
    "own-claim": 60_000,
    "own-keep": 0,
    "own-release": 0,
    "own-allow": 60_000,
    "own-disallow": 60_000,
  },
};
