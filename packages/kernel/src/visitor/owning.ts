import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  type Holder,
  type Owner,
  type OwnershipPolicy,
  ownerOf,
  owns,
  type WorldState,
  withheldFrom,
} from "@clockgrove/domain";
import type { VisitorSenses } from "./knowledge.js";
import { capital, thingName } from "./loads.js";
import type { VisitorMap } from "./map.js";
import { visitorTargetDenial } from "./reach.js";

/** The visitor who would do it, or the character `asked` who would do it for them. */
export interface Taker {
  readonly personaId: WorldPersonaId;
  readonly spaceId: SpaceId;
  readonly senses?: VisitorSenses;
  readonly asked?: { readonly by: WorldPersonaId };
}

/**
 * The visitor map with whose things are whose, for a world more than one player has been in. In a
 * world of one player nothing is asked of anyone, so the map says nothing of it.
 */
export function withOwners(
  policy: VisitorMap,
  ownership: OwnershipPolicy | undefined,
  shared: boolean,
): VisitorMap {
  return shared ? { ...policy, consent: { ...(ownership && { ownership }) } } : policy;
}

/** Whoever does an act: the visitor, or, when they asked a character, it and the visitor both. */
const doers = ({ personaId, asked }: Taker): readonly Holder[] =>
  asked === undefined
    ? [{ kind: "persona", personaId }]
    : [
        { kind: "character", objectId: personaId as string as ObjectId },
        { kind: "persona", personaId: asked.by },
      ];

/** Whose it is, told only as far as the visitor could know them. */
export function ownerInWords(
  policy: VisitorMap,
  state: WorldState,
  taker: Taker,
  owner: Owner,
): string {
  if (owner.kind === "persona") return "another player";
  if (owner.kind === "household") return "a household here";
  const { spaceId, senses } = taker;
  const personaId = taker.asked?.by ?? taker.personaId;
  const unknown = visitorTargetDenial(
    policy,
    state,
    spaceId,
    owner.objectId,
    senses && { personaId, senses },
  );
  return unknown ? "someone else" : thingName(policy, owner.objectId);
}

/**
 * Refuses to harm any of `ids` that is another's without their yes: what every act that takes, locks
 * away, breaks, forces or uses up a thing asks first ([ownership](../../../domain/docs/ownership.md)).
 * What goes to its own owner is no harm.
 */
export function consentDenial(
  policy: VisitorMap,
  state: WorldState,
  taker: Taker,
  ids: Iterable<string>,
  /** Whoever it would go to, or the thing it would go into. */
  to?: Holder | string,
) {
  if (policy.consent === undefined) return undefined;
  const { ownership } = policy.consent;
  const receiver =
    typeof to === "string" ? (ownerOf(state, ownership, to)?.owner ?? undefined) : to;
  for (const id of ids) {
    const held = doers(taker).map((who) => withheldFrom(state, ownership, id, who));
    const theirs = held[0];
    if (held.includes(undefined) || theirs === undefined) continue;
    const { owner } = theirs;
    if (receiver !== undefined) {
      if (receiver.kind === "household") {
        if (owner.kind === "household" && owner.householdId === receiver.householdId) continue;
      } else if (owns(state, ownership, owner, receiver)) continue;
    }
    return {
      ok: false,
      code: "not-yours",
      reason: `${capital(thingName(policy, id))} belongs to ${ownerInWords(policy, state, taker, owner)}, who has not said you may. You could ask them first.`,
    } as const;
  }
  return undefined;
}
