import { decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import { FIXED_ACT_LENGTHS, isCharacter } from "@clockgrove/domain";
import { burnedReason, isAsh, usableProperty } from "../ash.js";
import { visitorBodySenses } from "../body-senses.js";
import type { VisitorFamily } from "../family.js";
import {
  discovered,
  remembersPassage,
  type VisitorSenseFact,
  type VisitorSenses,
} from "../knowledge.js";
import { lighting, visitorRoomSight } from "../light.js";
import type { VisitorMap } from "../map.js";
import type { MobilityState } from "../possessions.js";
import {
  conditionDenial,
  type Here,
  resolveVisitorTarget,
  unknown,
  visitorDiscoveryCandidates,
  visitorInView,
} from "../reach.js";
import { nameReading, visitorHandle, visitorItemById, visitorItemsOf } from "../things.js";

export function replayVisitorSense(senses: VisitorSenses, fact: VisitorSenseFact): VisitorSenses {
  const visitor = { senses, personaId: fact.personaId };
  switch (fact.kind) {
    case "hid":
      return senses;
    case "moved": {
      // What they felt lies in the room they left.
      const { felt, ...left } = senses;
      const kept = felt ? left : senses;
      return remembersPassage(visitor, fact.fromSpaceId, fact.spaceId, fact.exit)
        ? kept
        : { ...kept, crossings: [...senses.crossings, fact] };
    }
    case "discovered":
      if (fact.felt)
        return senses.felt?.includes(fact.objectId)
          ? senses
          : { ...senses, felt: [...(senses.felt ?? []), fact.objectId] };
      return discovered(visitor, fact.objectId)
        ? senses
        : { ...senses, discoveries: [...senses.discoveries, fact] };
    case "light-changed": {
      if (senses.burning.includes(fact.objectId) === fact.burning) return senses;
      return {
        ...senses,
        burning: fact.burning
          ? [...senses.burning, fact.objectId]
          : senses.burning.filter((id) => id !== fact.objectId),
      };
    }
  }
}

type SensoryAction =
  | { readonly kind: "listen" | "touch" | "smell" | "taste" }
  | { readonly kind: "light" | "extinguish"; readonly target: string };

export function decideVisitorSense(
  policy: VisitorMap,
  current: MobilityState,
  visitor: Here,
  action: SensoryAction,
  recognized?: (id: string) => void,
) {
  const { personaId, spaceId, senses } = visitor;
  const facts: VisitorSenseFact[] = [];
  const found: { id: ObjectId; name: string; proper?: true; article?: string }[] = [];
  if ("target" in action) {
    const resolved = resolveVisitorTarget(policy, current, visitor, action.target);
    if (!resolved.ok) return resolved;
    const { objectId } = resolved;
    if (
      current.state.entities.find((entity) => entity.objectId === objectId)?.containment
        ?.containerId
    )
      return unknown;
    if (isAsh(current.state, objectId))
      return { ok: false, code: "not-light", reason: burnedReason } as const;
    const light = usableProperty(current.state, visitorItemById(policy, objectId), "light");
    if (!light)
      return { ok: false, code: "not-light", reason: "That is not a light source." } as const;
    const burning = action.kind === "light";
    if (senses.burning.includes(objectId) !== burning)
      facts.push({
        kind: "light-changed",
        personaId,
        objectId,
        burning,
        ...(burning && { light }),
      });
  } else {
    const light = lighting(policy, current.state, senses);
    // Remembering a thing removes it from the discovery list. It can still be sensed here.
    const candidates = visitorDiscoveryCandidates(
      policy,
      current,
      visitor,
      recognized &&
        ((item, rule) => {
          if (
            !(rule?.actions ? rule.actions.includes(action.kind) : item.discoverBy === action.kind)
          )
            return;
          if (!rule || !conditionDenial(policy, current.state, spaceId, light, rule, action.kind))
            recognized(item.id);
        }),
    );
    if (!candidates) return unknown;
    const applicable = candidates.filter(({ item, rule }) =>
      rule?.actions ? rule.actions.includes(action.kind) : item.discoverBy === action.kind,
    );
    if (!applicable.length) {
      // Listening and feeling around can answer each other with the pack's hint.
      // A scent or flavour must not suppress an unrelated sound or discovery.
      const refusal = candidates.find(
        ({ item, rule }) =>
          rule &&
          (item.discoverBy === action.kind ||
            ((action.kind === "listen" || action.kind === "touch") &&
              (item.discoverBy === "listen" || item.discoverBy === "touch"))),
      )?.rule;
      if (refusal) return { ok: false, code: "state-condition", reason: refusal.reason } as const;
    }
    for (const { item, fact, rule } of applicable) {
      if (rule) {
        const denial = conditionDenial(policy, current.state, spaceId, light, rule, action.kind);
        if (denial) return denial;
      }
      facts.push(fact);
      found.push({
        id: decodeOpaqueId(visitorHandle(policy, item), "ObjectId"),
        name: item.name,
        ...nameReading(item),
      });
    }
  }
  return { ok: true, facts, found } as const;
}

/** What hands meet in the dark: the loose, ordinary things of the room, but never who is in it. */
function feltInTheDark(policy: VisitorMap, current: MobilityState, visitor: Here) {
  const { senses, spaceId, personaId } = visitor;
  if (
    visitorRoomSight(policy, spaceId, current.state, senses).visible ||
    !visitorBodySenses(policy).includes("touch")
  )
    return [];
  return visitorItemsOf(
    policy,
    [...(visitorInView(policy, current, visitor, spaceId) ?? [])].flatMap(
      ([id, { entity, loose, held }]) => (loose && !held && !isCharacter(entity) ? [id] : []),
    ),
  )
    .filter((item) => !item.discoverBy)
    .map((item) => ({
      item,
      fact: {
        kind: "discovered",
        felt: true,
        personaId,
        objectId: decodeOpaqueId(item.id, "ObjectId"),
      } as const,
    }));
}

/** Cover belongs to a joined visitor's body in a living world. */
export function decideLivingSense(
  policy: VisitorMap,
  current: MobilityState,
  visitor: Here,
  action: SensoryAction | { readonly kind: "hide"; readonly target: string },
  recognized?: (id: string) => void,
) {
  const { senses } = visitor;
  if (action.kind !== "hide") {
    const decision = decideVisitorSense(policy, current, visitor, action, recognized);
    if (decision.ok && "target" in action && !decision.facts.length)
      return {
        ok: false,
        code: "light-unchanged",
        reason: action.kind === "light" ? "It is already lit." : "It is already out.",
      } as const;
    const felt = action.kind === "touch" ? feltInTheDark(policy, current, visitor) : [];
    const fresh = felt.filter(({ item }) => !senses.felt?.some((id) => id === item.id));
    // The pack's reason for finding nothing hidden waits until the hands meet nothing new.
    if (decision.ok ? !felt.length : !fresh.length) return decision;
    return {
      ok: true,
      facts: [...(decision.ok ? decision.facts : []), ...fresh.map(({ fact }) => fact)],
      found: [
        ...(decision.ok ? decision.found : []),
        ...felt.map(({ item }) => ({
          id: decodeOpaqueId(visitorHandle(policy, item), "ObjectId"),
          name: item.name,
          ...nameReading(item),
        })),
      ],
    } as const;
  }
  const resolved = resolveVisitorTarget(policy, current, visitor, action.target);
  if (!resolved.ok) return resolved;
  const { objectId } = resolved;
  const entity = current.state.entities.find((thing) => thing.objectId === objectId);
  if (
    !entity ||
    entity.containment?.containerId ||
    entity.heldBy ||
    current.possessions.some((held) => held.objectId === objectId)
  )
    return unknown;
  if (isAsh(current.state, objectId))
    return { ok: false, code: "no-cover", reason: burnedReason } as const;
  if (!usableProperty(current.state, visitorItemById(policy, objectId), "cover"))
    return { ok: false, code: "no-cover", reason: "That offers no cover." } as const;
  return {
    ok: true,
    facts: [{ kind: "hid", personaId: visitor.personaId, objectId }],
    found: [],
  } as const;
}

declare module "../family.js" {
  interface VisitorFamilies {
    sensing: true;
  }
}

export const sensingFamily: VisitorFamily<"sensing"> = {
  id: "sensing",
  timeless: Object.keys(FIXED_ACT_LENGTHS.sensing),
  lengths: {
    ...FIXED_ACT_LENGTHS.sensing,
    hide: 10_000,
    light: 10_000,
    extinguish: 10_000,
  },
};
