import { decodeOpaqueId, type SpaceId, type WorldPersonaId } from "@clockgrove/contracts";
import {
  borneBy,
  guestLabel,
  placeOfSpace,
  playerNameSchema,
  visitorNameKey,
  type WorldState,
} from "@clockgrove/domain";
import {
  actingHolder,
  burnedExitRequirements,
  commonsVisitorMap,
  decideVisitorAction,
  forbiddenHolds,
  lookAsVisitor,
  moveDenial,
  perceiveVisitorSpeech,
  placeBody,
  playerMap,
  settleHarm,
  type VisitorSenses,
  visitorDark,
  visitorInventory,
  visitorQuestion,
  visitorsOf,
} from "@clockgrove/kernel";
import { encodeCanonicalNode } from "../../canonical-node.js";
import { PlacesUnreadError } from "../../world-command/errors.js";
import { heldBy, refused, settling, type VisitorAct } from "../act.js";
import { carryTogether } from "../bearing.js";
import { endedFacts, transitionFacts, visitorOf } from "../bodies.js";
import { crossPlaces, outOfPlace } from "../crossing.js";
import { actsOfMove, perceivingActs } from "../deeds.js";
import { endingOf, isEndedStay, leavesForGood } from "../ending.js";
import { VISITOR_ENDED, VISITOR_LEAVE, VISITOR_MOBILITY, VISITOR_TRANSITION } from "../events.js";
import { endExchanges } from "../exchanges.js";
import type {
  InstalledVisitorPolicy,
  PerceiveRecorded,
  RecordedVisitorEvent,
  VisitorFamily,
} from "../family.js";
import {
  handsMap,
  movePossessions,
  putDownPossessions,
  refusedMovement,
  replayMobility,
  settlingWhoLeft,
} from "../mobility.js";
import { exitDestinations, exitMatches } from "../names.js";

import { offer, offersFrom } from "../offers.js";
import { actionOf, holdsOnly } from "../reading.js";
import { decodeVisitorTransition, witnessedVisit } from "../transitions.js";

export const VISITOR_JOIN = "visitor.join";
export const VISITOR_MOVE = "visitor.move";

declare module "../family.js" {
  interface VisitorFamilies {
    moving: { readonly playerName?: string };
  }
}

/**
 * The map a visitor joins or moves on. A resumed visitor is judged against the same commons overlay as
 * their moves, so a built room they entered (a lot the pack still declares closed) remains a place to
 * resume in.
 */
function mapFor(
  { policy, facts }: InstalledVisitorPolicy,
  personaId: WorldPersonaId,
  anchor: SpaceId | null,
  context?: { readonly state: WorldState; readonly senses: VisitorSenses },
) {
  if (!context) return policy;
  const { commons, simulationTime } = context.state;
  return commonsVisitorMap(
    playerMap({ ...policy, ...(facts && { facts }) }, context.state, { personaId }),
    commons,
    personaId,
    simulationTime,
    anchor ?? undefined,
  );
}

/** Whether the world has no place for one more. People who share a persona are each a player. */
function worldFull({ policy, locked, principalId, worldMembershipId, personaId }: VisitorAct) {
  if (policy.maximumPlayers === undefined) return false;
  const players = locked.players ?? locked.visitorListeners;
  if (!players) throw new TypeError("placed visitors unavailable");
  const others = players.filter(
    (visitor) =>
      visitor.principalId !== principalId ||
      visitor.worldMembershipId !== worldMembershipId ||
      visitor.personaId !== personaId,
  );
  return others.length + (locked.elsewhere?.players ?? 0) >= policy.maximumPlayers;
}

const readsAs = (name: string, skeleton: (text: string) => string) => {
  const normalized = name
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .normalize("NFKC")
    .trim()
    .replace(/\s+/gu, " ");
  // Fold after mapping too, since capitalizing Greek ν first loses its resemblance to v.
  const folded = normalized.toLowerCase().toUpperCase();
  return { spelling: skeleton(normalized).toUpperCase(), folded: skeleton(folded) };
};

function worldNameTaken({ behavior, policy, state }: VisitorAct, name: string) {
  const key = visitorNameKey(name);
  const matches = (label: string) => visitorNameKey(label) === key;
  return (
    policy.spaces.some((room) => matches(room.name)) ||
    policy.entities.some((item) => matches(item.name) || (item.group && matches(item.group))) ||
    behavior.policy.amounts?.kinds.some(({ one, many }) => matches(one) || matches(many)) ||
    state.entities.some(
      ({ individual, damage }) =>
        (individual && matches(individual.name)) || (damage?.piece && matches(damage.piece.name)),
    ) ||
    state.commons?.rooms.some((room) => matches(room.name)) ||
    state.commons?.objects.some((item) => matches(item.name))
  );
}

function unavailable(act: VisitorAct, chosen?: string) {
  const fallback = guestLabel(act.personaId);
  if (!fallback && chosen === undefined) return;
  // A live act receives only the bodies it names. Check all joins under the entry lock.
  const visitors = act.locked.live?.visitors.all() ?? act.state.visitors ?? [];
  const own = visitors.find(({ personaId }) => personaId === act.personaId);
  if (own) {
    if (chosen !== undefined && chosen !== (own.playerName ?? fallback))
      return refused({ code: "name-fixed", reason: "You already have a name in this world." });
    return;
  }
  const skeleton = act.installed.playerNameSkeleton;
  if (!skeleton) throw new TypeError("player name comparison unavailable");
  const label = chosen ?? fallback ?? "A visitor";
  // Check the whole world without disclosing which unseen thing has the name.
  if (worldNameTaken(act, label))
    return refused({
      code: "name-taken",
      reason: "That name is taken in this world. Choose a different name.",
    });
  const key = readsAs(label, skeleton);
  if (
    visitors.some(({ personaId, playerName }) => {
      const label = playerName ?? guestLabel(personaId);
      if (!label) return false;
      const other = readsAs(label, skeleton);
      return other.spelling === key.spelling || other.folded === key.folded;
    })
  )
    return refused({
      code: "name-taken",
      reason: "Another player in this world already has that name. Choose a different name.",
    });
  return undefined;
}

/** Each end knows its own way. A laden visitor may be both seen and heard. */
function perceivePassage(event: RecordedVisitorEvent): PerceiveRecorded {
  const visit = decodeVisitorTransition(event);
  const visitor = visitorOf(event.attribution);
  return (state, policy, options) => {
    const name = visitorsOf(state).body(visitor)?.playerName ?? guestLabel(visitor.personaId);
    const witnessed = new Set<string>();
    const side = (
      direction: "arrival" | "departure",
      modality: "sight" | "sound",
      ids: readonly string[] = [],
    ) => {
      const observers = ids.flatMap((observerId) => {
        if (witnessed.has(observerId)) return [];
        witnessed.add(observerId);
        return [{ observerId, modality, reasonCode: "space-contents" as const }];
      });
      if (!observers.length) return [];
      const away = direction === "departure" && visit.kind === "moved";
      const way = away ? visit.exit : visit.arrivalWay;
      return perceiveVisitorSpeech(
        state,
        {
          eventId: event.eventId,
          commandId: event.commandId,
          type: event.type,
          observers,
          spaceId: away ? visit.fromSpaceId : visit.spaceId,
          passage: {
            direction,
            ...(way && { way }),
            ...(modality === "sight" && name && { name }),
          },
        },
        policy,
        options,
      );
    };
    return [
      ...side("departure", "sight", visit.departures),
      ...side("arrival", "sight", visit.arrivals),
      ...side("departure", "sound", visit.heardDepartures),
      ...side("arrival", "sound", visit.heardArrivals),
    ];
  };
}

export const movingFamily: VisitorFamily<"moving"> = {
  id: "moving",
  commands: [VISITOR_JOIN, VISITOR_LEAVE, VISITOR_MOVE],
  events: [VISITOR_TRANSITION, VISITOR_MOBILITY, VISITOR_ENDED],
  perceived: true,
  unlearned: [VISITOR_JOIN, VISITOR_MOVE],
  recover: (event) => (event.type === VISITOR_TRANSITION ? perceivePassage(event) : undefined),
  recordedDenials: ["entry-denied", "too-dark"],
  decode({ type, payload, installed, personaId }) {
    if (type === VISITOR_JOIN) {
      const { name, ...rest } = payload;
      if (
        !holdsOnly(rest) &&
        !(holdsOnly(rest, "allowSkip") && typeof rest.allowSkip === "boolean")
      )
        return undefined;
      const parsed = playerNameSchema.optional().safeParse(name);
      if (!parsed.success) return undefined;
      return (anchor, context) => {
        const decision = decideVisitorAction(
          mapFor(installed, personaId, anchor, context),
          anchor,
          { kind: "join" },
          "map-only",
        );
        return decision.ok && parsed.data !== undefined
          ? { ...decision, playerName: parsed.data }
          : decision;
      };
    }
    if (
      type === VISITOR_LEAVE &&
      (holdsOnly(payload) || (holdsOnly(payload, "permanent") && payload.permanent === true))
    )
      return (anchor) =>
        decideVisitorAction(installed.policy, anchor, { kind: "leave" }, "map-only");
    const { exit } = payload;
    if (type !== VISITOR_MOVE || !holdsOnly(payload, "exit") || typeof exit !== "string")
      return undefined;
    return (anchor, context) => {
      const policy = mapFor(installed, personaId, anchor, context);
      const view =
        context &&
        lookAsVisitor(policy, anchor, context.state, context.possessions, {
          personaId,
          senses: context.senses,
        });
      const matches = view?.ok ? exitMatches(view.exits, exit) : [];
      if (matches.length > 1) return { ok: false, ...visitorQuestion(matches), code: "no-exit" };
      return decideVisitorAction(
        {
          ...policy,
          ...(context?.amounts && { amounts: context.amounts }),
        },
        anchor,
        { kind: "move", exit: matches[0]?.id ?? exit },
        context ? { ...context, personaId } : "map-only",
      );
    };
  },
  offers: offersFrom(({ act, exits, policy, state, perceived, spaceId, words }) => {
    const ways = policy.spaces.find((room) => room.id === spaceId)?.exits;
    const blocked = burnedExitRequirements(state, ways ?? [], perceived);
    return [
      ...exits
        .filter(({ name }) => !blocked.has(name))
        .map(({ name, description }) => {
          const says = `take the way called ${name}, ${description}`;
          return {
            ...offer({ kind: "move", exit: name }, says, VISITOR_MOVE, { exit: name }),
            suggestion: true as const,
          };
        }),
      ...(words && visitorDark(policy, spaceId, state, act.senses)
        ? [
            {
              ...offer(
                { kind: "unseen-way" },
                "go on by a way not listed here, in any direction",
                VISITOR_MOVE,
                {},
              ),
              unseen: true as const,
              refusal: { code: "too-dark", reason: "It is too dark to find that way." },
            },
          ]
        : []),
      {
        ...offer(
          { kind: "leave" },
          "leave this whole world and stop playing in it, which is never just going out of this room",
          VISITOR_LEAVE,
          {},
        ),
        ending: "Leave this world and stop playing in it?",
      },
    ];
  }),
  reads({ type, payload }, place) {
    const { anchor, world, behavior } = place;
    if (type !== VISITOR_MOVE || anchor === undefined) return {};
    const destinations = exitDestinations(place, payload.exit);
    // Whoever leaves the place is settled with it whole.
    const here = placeOfSpace(behavior, anchor);
    if (here && destinations.some((to) => !here.spaces.includes(to))) return undefined;
    // Only the parts for this interior need reading outside the crossing.
    const named = world.structure?.flatMap(({ id, build }) =>
      build && destinations.some((to) => to === build.interior) ? [id] : [],
    );
    return { spaces: destinations, ...(named?.length && { named }) };
  },
  run(act, { transition, playerName }) {
    const { locked, state, personaId, principalId, worldMembershipId, spaceId } = act;
    // What the other places know of who comes in is read with the lone act.
    if (transition?.kind === "joined" && state.place && !locked.elsewhere)
      throw new PlacesUnreadError();
    if (act.request.command.type === VISITOR_JOIN) {
      const denial = unavailable(act, playerName);
      if (denial) return { ...denial, visitorDenial: "policy-denied" };
    }
    // The journal records a full world as a policy denial; the caller gets its own code.
    if (transition?.kind === "joined" && worldFull(act))
      return {
        ...refused({
          code: "world-full",
          reason: "This world has no room for another player.",
        }),
        visitorDenial: "policy-denied",
      };
    if (transition?.kind === "left") {
      if (!locked.holdings) throw new TypeError("visitor inventory unavailable");
      const { possessions } = locked.holdings;
      const held = { ok: true, holdings: locked.holdings, anchor: spaceId } as const;
      const putDown = putDownPossessions(act, state, possessions, personaId, spaceId, (action) =>
        // What was held was in the open already, so putting it down changes no light.
        actsOfMove({ ...act, after: state }, held, action),
      );
      const by = locked.departing ? act.request.authorityDecision.inputs.personaId : undefined;
      const forGood = leavesForGood(act.request.command, locked) && endingOf(state, act, by);
      const visit = { ...witnessedVisit(transition, state, act), ...(forGood && { forGood }) };
      const append = act.append(VISITOR_TRANSITION, visit, {
        visitorSpaceId: undefined,
        receipt: { actText: forGood ? "You leave this world for good." : "You leave this world." },
        ...(forGood && state.place && { announced: true }),
        ...(putDown && { putDown, changed: putDown.next }),
        ...endExchanges(act, putDown?.next ?? state, { leaves: true }),
      });
      return perceivingActs(act, append, putDown?.next ?? state);
    }
    const person = actingHolder(act);
    const resident = person.kind === "character";
    const moved = transition?.kind === "moved" ? transition : undefined;
    const inventory = moved ? visitorInventory(locked.holdings?.possessions ?? [], personaId) : [];
    if (moved) {
      const denied = moveDenial(act, moved, inventory, person);
      if (denied) return { ...refused(denied), visitorDenial: "policy-denied" };
    }
    if (moved && outOfPlace(act.behavior.policy, state, spaceId)) return crossPlaces(act, moved);
    if (moved && borneBy(state, person, moved.fromSpaceId)) return carryTogether(act, moved);
    let settled: ReturnType<typeof settlingWhoLeft> | undefined;
    if (moved && (resident || inventory.length > 0)) {
      const held = heldBy(act);
      if (!held.ok) return held.refusal;
      const crossed = movePossessions(act, held, spaceId, moved.exit);
      if (!crossed.ok) return refusedMovement(crossed);
      settled = settlingWhoLeft(act, crossed);
    }
    const movement = settled?.movement;
    const criticalHealth = act.behavior.policy.wellbeing?.criticalHealth;
    const water =
      moved && act.policy.playerNeeds?.harmSteps?.deepWater && criticalHealth !== undefined
        ? settleHarm(
            resident ? movement!.next : placeBody(movement?.next ?? state, act, moved, act.eventId),
            act.policy,
            { kind: "deepWater", before: state },
            act.eventId,
            criticalHealth,
          )
        : undefined;
    if (water && !water.ok) return { ...refused(water), visitorDenial: "policy-denied" };
    // Replay folds the old room's integration after the transition. Its absolute
    // health must include the entry injury or it would heal the led resident.
    if (water?.changes.length && settled?.lifecycle) {
      const entries = new Map(
        water.state.wellbeing?.entries.map((entry) => [entry.objectId, entry]),
      );
      settled = {
        ...settled,
        lifecycle: settled.lifecycle.map((event) => {
          if (event.type !== "wellbeing.integrated") return event;
          const entry = entries.get(event.payload.objectId);
          return entry
            ? {
                ...event,
                payload: {
                  ...event.payload,
                  health: entry.health,
                  healthRemainder: entry.healthRemainder,
                },
              }
            : event;
        }),
      };
    }
    const settlement = settling(act);
    const last = transition?.kind === "joined" ? locked.elsewhere?.last : undefined;
    // A new stay takes the name of the one that ended, and nothing else.
    const ended =
      transition?.kind === "joined"
        ? state.visitors?.find(
            (body) =>
              body.principalId === principalId &&
              body.personaId === personaId &&
              body.worldMembershipId !== worldMembershipId &&
              isEndedStay(body),
          )
        : undefined;
    const name = playerName ?? last?.playerName ?? ended?.playerName;
    // A name-only transfer would replace the returning body's knowledge and fatigue.
    const forbidden =
      moved && state.holdsFor
        ? forbiddenHolds(handsMap(act.installed), state, {
            spaceId: moved.spaceId,
            personaId,
            roles: act.request.authorityDecision.inputs.roles,
          })
        : [];
    const namingNewVisitor =
      playerName && !state.visitors?.some((body) => body.personaId === personaId);
    return act.append(
      VISITOR_TRANSITION,
      transition && {
        ...witnessedVisit(
          movement?.laden && moved ? { ...moved, laden: true } : transition,
          state,
          act,
          movement?.next,
        ),
        ...(forbidden.length && { forbiddenHolds: forbidden }),
        ...(water?.changes.length && { waterHarm: { changes: water.changes, criticalHealth } }),
        ...(transition.kind === "joined" && act.policy.playerNeeds && { playerNeeds: true }),
        ...((last || ended || namingNewVisitor) && {
          from: encodeCanonicalNode({
            ...(name && { playerName: name }),
            ...(last?.stallPaidOnce && { stallPaidOnce: true }),
            ...(last?.moves && { moves: last.moves }),
            ...(last?.needs && { needs: last.needs }),
            ...(last?.knowHow && { knowHow: last.knowHow }),
            ...(last?.lessons && { lessons: last.lessons }),
            ...(last?.tiredUntil !== undefined && { tiredUntil: last.tiredUntil }),
          }),
        }),
      },
      {
        ...settled,
        // What they bring from there is because of how they left it.
        ...(last && { causationId: decodeOpaqueId(last.placedBy, "CausationId") }),
        ...(moved &&
          endExchanges(act, movement?.next ?? state, {
            leaves: true,
            gone: movement?.payload.objectIds ?? [],
            earlier: settled?.lifecycle,
          })),
        ...(moved && {
          settlement: {
            ...settlement,
            // The visitor hears from where they arrive.
            listeners: settlement.listeners.map((listener) =>
              listener.personaId === personaId &&
              listener.principalId === principalId &&
              listener.worldMembershipId === worldMembershipId
                ? { ...listener, spaceId }
                : listener,
            ),
            action: { kind: "move", transition: moved, after: movement?.next ?? state },
          },
        }),
      },
    );
  },
  replay: { [VISITOR_MOBILITY]: replayMobility },
  facts: {
    [VISITOR_TRANSITION]: transitionFacts,
    [VISITOR_ENDED]: endedFacts,
    // Whoever crosses still holds what they carry.
    [VISITOR_MOBILITY]: (state, { payload }) =>
      actionOf(payload)?.kind === "crossSpace" ? state : undefined,
  },
};
