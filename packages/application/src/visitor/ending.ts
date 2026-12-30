import { decodeOpaqueId, type ObjectId, type WorldPersonaId } from "@clockgrove/contracts";
import {
  applyOwnershipPass,
  applyWorldCommonsFact,
  createWorldState,
  endPlotClaim,
  type Holder,
  type StayEnding,
  stayEndedSchema,
  stayEndingSchema,
  type UndoneFact,
  type VisitorBody,
  type WorldState,
} from "@clockgrove/domain";
import { isPlaced, stepOutBody, withBody } from "@clockgrove/kernel";
import { PartitionStateIntegrityError } from "../partition-state.js";
import type { LockedPartitionState } from "../world-command/types.js";
import { VISITOR_ENDED, VISITOR_LEAVE } from "./events.js";
import { isRecord } from "./reading.js";

/** Whose stay ended. Their membership differs from place to place, so an ending names the person. */
export type EndedPlayer = Pick<VisitorBody, "principalId" | "personaId">;

/** `visitor.ended`: the end of a stay whose player stood nowhere in this place. */
export function decodeStayEnded(payload: unknown) {
  const parsed = stayEndedSchema.safeParse(payload);
  if (!parsed.success) throw new PartitionStateIntegrityError("malformed-document");
  const { principalId, personaId, ...rest } = parsed.data;
  return {
    ...rest,
    player: endedPlayer({ principalId, personaId }),
  };
}

const endedPlayer = (one: { principalId: string; personaId: string }): EndedPlayer => ({
  principalId: decodeOpaqueId(one.principalId, "PrincipalId"),
  personaId: decodeOpaqueId(one.personaId, "WorldPersonaId"),
});

export function stayEndingOf(value: unknown): StayEnding {
  const parsed = stayEndingSchema.safeParse(value);
  if (!parsed.success) throw new PartitionStateIntegrityError("malformed-document");
  return parsed.data;
}

/** Who left for good by an event of `VisitorTransition` or `visitor.ended`, as the world's owner reads it. */
export function departureOf({
  type,
  payload,
  attribution,
}: {
  readonly type: string;
  readonly payload: unknown;
  readonly attribution: { readonly personaId?: string | undefined };
}): { readonly personaId: string; readonly forGood: true; readonly by?: string } | undefined {
  if (!isRecord(payload) || !isRecord(payload.forGood) || payload.elsewhere) return undefined;
  const personaId = type === VISITOR_ENDED ? payload.personaId : attribution.personaId;
  if (typeof personaId !== "string") return undefined;
  const { by } = payload.forGood;
  return { personaId, forGood: true, ...(typeof by === "string" && { by }) };
}

/** Whether a leave ends the stay: its player's own word, or a removal. */
export const leavesForGood = (
  { type, payload }: { readonly type: string; readonly payload: unknown },
  { departing }: Pick<LockedPartitionState, "departing">,
): boolean =>
  type === VISITOR_LEAVE &&
  (departing !== undefined || (isRecord(payload) && payload.permanent === true));

/** A body an ended stay left: it knows nothing, so whoever comes after takes only its name. */
export const isEndedStay = (body: VisitorBody): boolean =>
  !isPlaced(body) &&
  !(body.needs || body.knowHow || body.lessons || body.places || body.steppedOut || body.moves) &&
  body.tiredUntil === undefined &&
  body.discoveries.length + body.crossings.length === 0;

/** A persona two people share stays the other's, with all it owns. */
const sharesPersona = ({ visitors = [] }: WorldState, { principalId, personaId }: EndedPlayer) =>
  visitors.some((body) => body.personaId === personaId && body.principalId !== principalId);

/** An undo does not bring back a player who left for good: what it restored of them ends again. */
export const stillEnded = (state: WorldState, players: UndoneFact["ended"] = []): WorldState =>
  players.reduce((next, player) => endStay(next, endedPlayer(player)), state);

/** What in this place becomes nobody's when a player's stay ends. */
export function endingOf(state: WorldState, player: EndedPlayer, by?: string): StayEnding {
  const mine = !sharesPersona(state, player);
  const { personaId } = player;
  const things = state.entities
    .filter(({ ownership }) => {
      const owner = ownership?.owner;
      return mine && owner?.kind === "persona" && owner.personaId === personaId;
    })
    .map(({ objectId }) => objectId);
  const spaces = (state.commons?.owners ?? [])
    .filter(({ personaIds }) => mine && personaIds.includes(personaId))
    .map(({ spaceId }) => spaceId);
  const plots = (state.plots ?? [])
    .filter(({ holderPersonaId }) => mine && holderPersonaId === personaId)
    .map(({ plotId }) => plotId);
  return {
    ...(by && { by }),
    ...(things.length && { things }),
    ...(spaces.length && { spaces }),
    ...(plots.length && { plots }),
  };
}

/** Another's yes to the person ends with their stay, as theirs to others ends with what they owned. */
function withoutPermissions(state: WorldState, personaId: WorldPersonaId): WorldState {
  const theirs = (one: Holder) => one.kind === "persona" && one.personaId === personaId;
  const { commons, plots } = state;
  return {
    ...state,
    entities: state.entities.map((thing) => {
      if (!thing.ownership?.allows?.some(theirs)) return thing;
      const { allows, ...ownership } = thing.ownership;
      const others = allows.filter((one) => !theirs(one));
      return {
        ...thing,
        ownership: { ...ownership, ...(others.length > 0 && { allows: others }) },
      };
    }),
    ...(commons && {
      commons: {
        ...commons,
        rooms: commons.rooms.map((room) =>
          room.admitted.includes(personaId)
            ? { ...room, admitted: room.admitted.filter((one) => one !== personaId) }
            : room,
        ),
      },
    }),
    ...(plots && {
      plots: plots.map((plot) => {
        if (!plot.helpers?.some((one) => one.personaId === personaId)) return plot;
        const { helpers, ...rest } = plot;
        const others = helpers.filter((one) => one.personaId !== personaId);
        return { ...rest, ...(others.length > 0 && { helpers: others }) };
      }),
    }),
  };
}

/**
 * The state once a player's stay ended for good: what they owned is nobody's, no permission of theirs
 * stands, and their bodies keep only the name. One still standing, as an undo can leave it, drops what
 * it holds first.
 */
export function endStay(
  state: WorldState,
  player: EndedPlayer,
  ending: StayEnding = endingOf(state, player),
  sparesPlaced = false,
): WorldState {
  const { principalId, personaId } = player;
  let next = state;
  for (const objectId of ending.things ?? [])
    next = applyOwnershipPass(next, {
      objectId: objectId as ObjectId,
      from: { kind: "persona", personaId },
      owner: null,
      by: "release",
    });
  for (const spaceId of ending.spaces ?? [])
    next = applyWorldCommonsFact(next, {
      action: "release",
      personaId,
      spaceId,
      standing: "stays",
    });
  // A crop that stays is not named by the end of its claim.
  for (const plotId of ending.plots ?? []) next = endPlotClaim(next, plotId, "", "stays", true);
  if (!sharesPersona(state, player)) next = withoutPermissions(next, personaId);
  const ends = (body: VisitorBody) =>
    body.principalId === principalId && !(sparesPlaced && (isPlaced(body) || body.steppedOut));
  for (const here of state.visitors ?? []) {
    if (!ends(here) || !isPlaced(here)) continue;
    const { steppedOut: _, ...body } = here;
    next = stepOutBody(withBody(next, body), body, body.placedBy, { steppedOutBody: "out" });
  }
  return createWorldState({
    ...next,
    ...(next.visitors && {
      visitors: next.visitors.map((body): VisitorBody => {
        if (!ends(body)) return body;
        const { worldMembershipId, playerName, placedBy, turn } = body;
        return {
          principalId,
          worldMembershipId,
          personaId: body.personaId,
          ...(playerName && { playerName }),
          spaceId: null,
          placedBy,
          turn,
          discoveries: [],
          crossings: [],
        };
      }),
    }),
  });
}
