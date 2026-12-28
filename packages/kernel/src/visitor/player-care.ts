// package-export: *

import type { EventId, SpatialFrameId } from "@clockgrove/contracts";
import {
  sha256Hex,
  type VisitorIdentity,
  visitorKey,
  type WorldState,
  withoutLiftsOf,
} from "@clockgrove/domain";
import { canonicalBytes } from "../canonical.js";
import { screenedByCover } from "../world/pursuit.js";
import { heldAtBody, sensesOf, visitorsOf, withBody } from "./bodies.js";
import { visitorBodySenses } from "./body-senses.js";
import { knownTo } from "./know-how.js";
import { lighting } from "./light.js";
import type { VisitorMap } from "./map.js";
import { recoverPlayer } from "./player-setback.js";

export { fallPossessions } from "./player-setback.js";

export type PlayerCare = "injure" | "lasting" | "fatal" | "treat";

/** Agreement and prior warning come from the affected member's journal, never the acting client's payload. */
export interface PlayerConsent {
  readonly player: VisitorIdentity;
  readonly agreed: readonly string[];
  readonly warning?: string;
}

export function applyPlayerCare(
  state: WorldState,
  map: Pick<VisitorMap, "playerNeeds"> & { readonly game?: { readonly harm?: true } },
  actor: VisitorIdentity,
  target: VisitorIdentity,
  action: PlayerCare,
  cause: EventId,
  consent?: PlayerConsent,
  wakeFrameId?: SpatialFrameId,
  departing = false,
) {
  const visitors = visitorsOf(state);
  const who = visitors.body(actor);
  const body = visitors.body(target);
  const needs = body?.needs;
  if (
    !map.playerNeeds ||
    !who?.spaceId ||
    who.steppedOut ||
    who.needs?.diedBy ||
    !body ||
    body.spaceId !== who.spaceId ||
    !needs ||
    needs.diedBy
  )
    return { ok: false, code: "unreachable" } as const;
  if (action === "treat") {
    const { illness, injury, ...rest } = needs;
    if (!illness && (!injury || injury.lasting))
      return { ok: false, code: "nothing-to-treat" } as const;
    return {
      ok: true,
      state: withBody(state, {
        ...body,
        needs: { ...rest, ...(injury?.lasting && { injury }), treatedBy: cause },
      }),
    } as const;
  }
  if (
    !map.game?.harm ||
    !consent ||
    visitorKey(consent.player) !== visitorKey(body) ||
    !consent.agreed.includes("harm")
  )
    return { ok: false, code: "no-harm" } as const;
  if (
    action !== "injure" &&
    (body.steppedOut || visitorKey(who) !== visitorKey(body) || !consent.agreed.includes(action))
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
      needs: { ...needs, injury: { cause, lasting: action === "lasting" } },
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
  const viewer = visitors.body(observer);
  const body = visitors.body(target);
  const needs = body?.needs;
  if (
    !map.playerNeeds ||
    !viewer?.spaceId ||
    viewer.steppedOut ||
    viewer.needs?.diedBy ||
    !needs ||
    viewer.spaceId !== body?.spaceId ||
    screenedByCover(state, viewer.spaceId, body.coverId) ||
    !visitorBodySenses(map).includes("sight") ||
    lighting(map, state, sensesOf(visitors, viewer)).dark(viewer.spaceId)
  )
    return undefined;
  const diagnosis = map.playerNeeds.diagnosis;
  const informed =
    diagnosis &&
    knownTo(map, state, { kind: "persona", personaId: viewer.personaId }).some(
      (k) => k.id === diagnosis,
    );
  return {
    worn: needs.worn.filter((id) => heldAtBody(state, body, id)),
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
