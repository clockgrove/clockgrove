// package-export: *

import { type EventId, type SpatialFrameId, sentenceName } from "@clockgrove/contracts";
import {
  exposed,
  findEntity,
  type Holder,
  isCharacter,
  sha256Hex,
  type VisitorBody,
  type VisitorIdentity,
  visitorKey,
  type WorldState,
  withoutLiftsOf,
} from "@clockgrove/domain";
import { canonicalBytes } from "../canonical.js";
import { screenedByCover } from "../world/pursuit.js";
import { isAsh } from "./ash.js";
import { heldAtBody, sensesOf, visitorsOf, withBody } from "./bodies.js";
import { visitorBodySenses } from "./body-senses.js";
import { actingHolder } from "./game-turns.js";
import { knownTo } from "./know-how.js";
import type { VisitorObserver } from "./knowledge.js";
import { lighting } from "./light.js";
import type { VisitorMap } from "./map.js";
import { playerProfile } from "./player-profile.js";
import { recoverPlayer } from "./player-setback.js";
import type { ExaminedFact } from "./sensed-facts.js";
import { visitorItem, visitorItemById } from "./things.js";

export { fallPossessions } from "./player-setback.js";

/** Where someone can tend a player. A character has no visitor needs or membership. */
export function caregiverSpace(state: WorldState, actor: VisitorIdentity) {
  const person = actingHolder(actor);
  if (person.kind === "character") {
    const entity = findEntity(state.entities, person.objectId);
    return isCharacter(entity) ? entity.spaceId : undefined;
  }
  const body = visitorsOf(state).body(actor);
  return body?.steppedOut || body?.needs?.diedBy ? undefined : body?.spaceId;
}

export type PlayerCare = "injure" | "lasting" | "fatal" | "treat";

/** Agreement and prior warning come from the affected member's journal, never the acting client's payload. */
export interface PlayerConsent {
  readonly player: VisitorIdentity;
  readonly agreed: readonly string[];
  readonly warning?: string;
}

export function hasTreatment(
  state: WorldState,
  map: Pick<VisitorMap, "bodies">,
  actor: VisitorIdentity,
  target: VisitorIdentity,
) {
  const item = playerProfile(map, state, target)?.mendedBy;
  if (!item) return true;
  const thing = findEntity(state.entities, item);
  if (!thing || isAsh(state, item) || thing.useCondition?.consumed) return false;
  const person = actingHolder(actor);
  if (person.kind === "character")
    return (
      thing.heldBy?.kind === "character" &&
      thing.heldBy.objectId === person.objectId &&
      exposed(thing) &&
      thing.spaceId === caregiverSpace(state, actor)
    );
  const body = visitorsOf(state).body(actor);
  return !!body && heldAtBody(state, body, item);
}

export function applyPlayerCare(
  state: WorldState,
  map: Pick<VisitorMap, "playerNeeds" | "harm" | "bodies">,
  actor: VisitorIdentity,
  target: VisitorIdentity,
  action: PlayerCare,
  cause: EventId,
  consent?: PlayerConsent,
  wakeFrameId?: SpatialFrameId,
  departing = false,
) {
  const visitors = visitorsOf(state);
  const here = caregiverSpace(state, actor);
  const body = visitors.body(target);
  const needs = body?.needs;
  if (!map.playerNeeds || !here || !body || body.spaceId !== here || !needs || needs.diedBy)
    return { ok: false, code: "unreachable" } as const;
  if (action === "treat") {
    const { illness, illnessSigns: _, injury, ...rest } = needs;
    if (!illness && (!injury || injury.lasting))
      return { ok: false, code: "nothing-to-treat" } as const;
    if (!hasTreatment(state, map, actor, target))
      return {
        ok: false,
        code: "unusable",
        reason: "You need to hold the treatment item for this body.",
      } as const;
    const cleared = { entered: false, at: state.simulationTime };
    return {
      ok: true,
      state: withBody(state, {
        ...body,
        needs: {
          ...rest,
          ...(injury?.lasting && { injury }),
          treatedBy: cause,
          thresholds: {
            ...needs.thresholds,
            ...(illness && { ill: cleared }),
            ...(injury && !injury.lasting && { hurt: cleared }),
          },
        },
      }),
    } as const;
  }
  if (
    !map.harm ||
    !consent ||
    visitorKey(consent.player) !== visitorKey(body) ||
    !consent.agreed.includes("harm")
  )
    return { ok: false, code: "no-harm" } as const;
  if (
    action !== "injure" &&
    (body.steppedOut || visitorKey(actor) !== visitorKey(body) || !consent.agreed.includes(action))
  )
    return { ok: false, code: "no-consent" } as const;
  if (action === "fatal") {
    if (needs.health !== 0) return { ok: false, code: "not-fatal" } as const;
    const { setback } = map.playerNeeds;
    if (setback && !wakeFrameId) return { ok: false, code: "no-wake-frame" } as const;
    const warning = sha256Hex(
      canonicalBytes({
        world: state.worldId,
        timeline: state.timelineId,
        partition: state.partitionId,
        revision: state.revision,
        player: visitorKey(body),
        space: body.spaceId,
        needs,
        action,
        ...(setback && { setback, wakeFrameId }),
        ...(departing && { departing }),
      }),
    );
    if (consent.warning !== warning) return { ok: false, code: "confirm-fatal", warning } as const;
    const { standing: _, ...rest } = body;
    const released = withoutLiftsOf(state, {
      from: body.spaceId,
      person: { kind: "persona", personaId: body.personaId },
      others: visitors
        .using(body.personaId)
        .filter((other) => other !== body && !other.needs?.diedBy),
    });
    if (setback && wakeFrameId) {
      const recovered = recoverPlayer(released, body, setback, wakeFrameId, departing);
      return recovered
        ? ({ ok: true, state: recovered } as const)
        : ({ ok: false, code: "cannot-relocate" } as const);
    }
    return {
      ok: true,
      state: withBody(released, { ...rest, needs: { ...needs, diedBy: cause } }),
    } as const;
  }
  if (needs.injury?.lasting) return { ok: false, code: "lasting-injury" } as const;
  return {
    ok: true,
    state: withBody(state, {
      ...body,
      needs: {
        ...needs,
        injury: { cause, lasting: action === "lasting" },
        ...(!needs.injury && {
          thresholds: { ...needs.thresholds, hurt: { entered: true, at: state.simulationTime } },
        }),
      },
    }),
  } as const;
}

/** Only local, visible signs are public. Even the cause is withheld without diagnostic knowledge. */
export function observePlayer(
  state: WorldState,
  map: VisitorMap,
  observer: VisitorIdentity,
  target: VisitorIdentity,
) {
  const visitors = visitorsOf(state);
  const here = caregiverSpace(state, observer);
  const body = visitors.body(target);
  const needs = body?.needs;
  if (
    !map.playerNeeds ||
    !here ||
    !needs ||
    here !== body?.spaceId ||
    screenedByCover(state, here, body.coverId) ||
    !visitorBodySenses(map).includes("sight") ||
    lighting(map, state, sensesOf(visitors, observer)).dark(here)
  )
    return undefined;
  const informed = canDiagnose(map, state, actingHolder(observer));
  return {
    worn: needs.worn.filter((id) => !isAsh(state, id) && heldAtBody(state, body, id)),
    injured: !!needs.injury,
    ill: !!needs.illness,
    treated: !!needs.treatedBy,
    dead: !!needs.diedBy,
    ...(informed && {
      causes: {
        ...(needs.injury && { injury: needs.injury.cause }),
        ...(needs.illness && { illness: needs.illness }),
        ...(needs.treatedBy && { treatment: needs.treatedBy }),
        ...(needs.diedBy && { death: needs.diedBy }),
      },
    }),
  };
}

function canDiagnose(map: VisitorMap, state: WorldState, person: Holder) {
  const diagnosis = map.playerNeeds?.diagnosis;
  return diagnosis && knownTo(map, state, person).some((k) => k.id === diagnosis);
}

/** Sight only, after the caller has checked the body is visible. Never name an unseen incident. */
export function visiblePlayerFacts(
  state: WorldState,
  map: VisitorMap,
  observer: VisitorObserver,
  person: Holder | undefined,
  body: VisitorBody,
): ExaminedFact[] {
  const needs = body.needs;
  if (!map.playerNeeds || !needs) return [];
  const facts: ExaminedFact[] = [];
  const tell = (fact: string, value: string, words: string) =>
    facts.push({ fact, value, words, senses: ["sight"] });
  for (const id of needs.worn) {
    if (isAsh(state, id) || !heldAtBody(state, body, id)) continue;
    const item = visitorItemById(map, id);
    const view = item && visitorItem(map, observer, item, true);
    if (view) tell("wears", view.name, `They wear ${sentenceName(view)}.`);
  }
  const { injury, illness, diedBy, treatedBy } = needs;
  if (diedBy) tell("condition", "dead", "They appear dead.");
  if (injury) tell("condition", "hurt", "They look hurt.");
  if (illness) tell("condition", "ill", "They look ill.");
  if (!diedBy && !injury && !illness) tell("condition", "well", "They look well and unhurt.");
  if (treatedBy) tell("condition", "treated", "They show signs of treatment.");
  if (person && canDiagnose(map, state, person)) {
    if (injury) {
      const kind = injury.lasting ? "lasting" : "treatable";
      const cause =
        injury.sign === "impact"
          ? "The wound is consistent with an impact."
          : injury.sign === "immersion"
            ? "There are signs of immersion in water."
            : "Its cause is unclear.";
      tell("diagnosis", kind, `The injury is ${kind}. ${cause}`);
    }
    if (illness) {
      const cause = injury?.cause === illness ? "the injury" : "a critical decline in health";
      tell("diagnosis", cause, `The illness appears to have followed ${cause}.`);
      const causes = { hungry: "hunger", thirsty: "dehydration", wet: "prolonged wetness" };
      for (const sign of needs.illnessSigns ?? []) {
        const factor = causes[sign];
        tell("diagnosis", factor, `Signs suggest ${factor} contributed.`);
      }
    }
    if (diedBy) tell("diagnosis", "fatal", "Their health failed completely.");
    if (injury || illness)
      tell(
        "diagnosis",
        "untreated",
        treatedBy
          ? "Despite earlier treatment, the current condition remains unresolved."
          : "There is no sign of treatment.",
      );
    else if (treatedBy)
      tell("diagnosis", "resolved", "Treatment has cleared the visible symptoms.");
  }
  return facts;
}
