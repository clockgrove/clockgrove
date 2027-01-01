import { decodeOpaqueId, type SpaceId } from "@clockgrove/contracts";
import {
  findEntity,
  heldForSomeone,
  type VisitorIdentity,
  visitorKey,
  type WorldState,
  waterSensitiveLight,
} from "@clockgrove/domain";
import {
  actingHolder,
  type BodyAction,
  burnedReason,
  canDressPlayer,
  canonicalBytes,
  chooseHarm,
  consentDenial,
  decideBodyAction,
  fallPossessions,
  type HarmChoice,
  hasTreatment,
  identifiableItem,
  isAsh,
  localPlayer,
  mealRelief,
  observedMove,
  observePlayer,
  PLAIN_FEEDS,
  perceiveVisitorSpeech,
  playerCondition,
  playerDangerWarnings,
  playerProfile,
  replayHarmChoice,
  type Serving,
  sha256Hex,
  usableCondition,
  usableResource,
  type VisitorMap,
  visiblePlayerFacts,
  visitorAudience,
  visitorHandle,
  visitorInView,
  visitorInventory,
  visitorItemById,
  visitorRoomSight,
  visitorsOf,
} from "@clockgrove/kernel";
import { PartitionStateIntegrityError } from "../../partition-state.js";
import { refused, type VisitorAct } from "../act.js";
import { visitorOf } from "../bodies.js";
import { causedEvents, followed } from "../causing.js";
import { confirmationOf, confirming } from "../confirming.js";
import { crossPlaces, outOfPlace } from "../crossing.js";
import type { VisitorFamily } from "../family.js";
import { thing as actThing } from "../handling.js";
import { isHarmChoice } from "../harm-choice.js";
import { keptDenial } from "../holding-for.js";
import { frameOf } from "../mobility.js";
import { offer, offersFrom, type VisitorOffer, type VisitorScene } from "../offers.js";
import { decodeAction, holdsOnly, isRecord, isStringArray, joined } from "../reading.js";
import { atRecordedTime } from "../recorded.js";
import { rememberPlacement } from "../transitions.js";

const CARE = "visitor.care";
type Care = BodyAction | { readonly kind: "harm-agreement"; readonly choice: HarmChoice };

declare module "../family.js" {
  interface VisitorFamilies {
    care: { readonly care: Care; readonly confirmCommandId?: string };
  }
}

function read(value: unknown) {
  return decodeAction<Care>(
    {
      condition: [],
      "harm-agreement": ["choice"],
      eat: ["objectId"],
      drink: ["objectId"],
      wear: ["objectId"],
      remove: ["objectId"],
      observe: ["personaId"],
      treat: ["personaId"],
      injure: ["agree"],
      lasting: ["agree"],
      fatal: ["agree"],
    },
    value,
    (field, v) => {
      if (field === "choice") return v === "present" || v === "including-away" || v === "withdraw";
      if (field === "agree")
        return (
          isStringArray(v) &&
          // Harm plus at most one explicit irreversible consequence.
          v.length <= 2 &&
          new Set(v).size === v.length &&
          v.every((term) => term === "harm" || term === "lasting" || term === "fatal")
        );
      decodeOpaqueId(v, field === "objectId" ? "ObjectId" : "WorldPersonaId");
      return true;
    },
  );
}

// Keep the specific answer in the receipt and the journal's standard denial in the decision.
const unavailable = (code: string) => ({
  ...refused({ code, reason: "You cannot do that with this body here." }),
  visitorDenial: "policy-denied",
});

function isServing(value: unknown): value is Serving {
  const points = (n: unknown) =>
    typeof n === "number" && Number.isInteger(n) && n > 0 && n <= 10000;
  return isRecord(value) && points(value.relief) && (!("urgent" in value) || points(value.urgent));
}

type Setback = NonNullable<NonNullable<VisitorMap["playerNeeds"]>["setback"]>;

function recordedRecovery(payload: Readonly<Record<string, unknown>>, action: BodyAction) {
  if (!("setback" in payload || "wakeFrameId" in payload)) return;
  const { setback } = payload;
  if (
    action.kind !== "fatal" ||
    !isRecord(setback) ||
    typeof setback.wakeSpaceId !== "string" ||
    (setback.drop !== "all" && !isStringArray(setback.drop)) ||
    typeof setback.extinguish !== "boolean" ||
    typeof setback.healthCost !== "number" ||
    !Number.isSafeInteger(setback.healthCost) ||
    setback.healthCost < 0 ||
    setback.healthCost >= 10000
  )
    throw new PartitionStateIntegrityError("malformed-document");
  return {
    setback: {
      wakeSpaceId: setback.wakeSpaceId,
      drop: setback.drop,
      extinguish: setback.extinguish,
      healthCost: setback.healthCost,
    } satisfies Setback,
    wakeFrameId: decodeOpaqueId(payload.wakeFrameId, "SpatialFrameId"),
  };
}

/** Only the player warned at this journal head should see the receipt again. */
export function fatalScene(state: WorldState, player: VisitorIdentity, head: bigint) {
  return sha256Hex(
    canonicalBytes([
      state.worldId,
      state.timelineId,
      state.partitionId,
      state.revision,
      visitorKey(player),
      head,
    ]),
  );
}

function consequence(act: VisitorAct, setback?: Setback) {
  const { policy, state, spaceId } = act;
  const sight = visitorRoomSight(policy, spaceId, state, act.senses);
  const here = sight.visible
    ? "in " + policy.spaces.find((room) => room.id === spaceId)!.name
    : "here";
  const history = policy.playerNeeds?.finalDeath
    ? "Everyone’s saved points will be erased. You cannot undo this death."
    : "No saved points will be erased.";
  const ask = "Take the fatal step?";
  if (!setback)
    return [
      "This will end your body's life permanently.",
      "Your possessions stay with your body " + here + ".",
      history,
      ask,
    ].join(" ");
  const wake = visitorRoomSight(policy, setback.wakeSpaceId, state, act.senses).visible
    ? " in " + policy.spaces.find(({ id }) => id === setback.wakeSpaceId)!.name
    : "";
  const { dropped, carried } = fallPossessions(state, visitorsOf(state).body(act)!, setback.drop);
  const visible = visitorInView(policy, act.current, act, spaceId);
  const names = [...dropped].sort().flatMap((id) => {
    const seen = visible?.get(id);
    const known = seen && identifiableItem(policy, act, id, !sight.dark, seen.held, seen.entity);
    return known ? [known.name] : [];
  });
  return [
    "You will die and wake" + wake + " with " + (10000 - setback.healthCost) + " health.",
    setback.drop === "all"
      ? "You will drop everything you carry " +
        here +
        (names.length ? ", including " + names.join(", ") : "") +
        "."
      : setback.drop.length
        ? "You will leave " +
          (names.length ? names.join(", ") : "any designated belongings") +
          " " +
          here +
          " and keep the rest."
        : "You keep everything you carry.",
    setback.extinguish &&
      ([...carried].some((id) => {
        const thing = findEntity(state.entities, id);
        return thing?.burning && !waterSensitiveLight(thing);
      })
        ? "Carried fires and water-sensitive lights will go out."
        : "Your lights will go out."),
    history,
    ask,
  ]
    .filter(Boolean)
    .join(" ");
}

/** The same visible choices for the referee and a living guest look. */
export function careOffers({
  act,
  state,
  policy,
  things,
  people,
  personaId,
}: Pick<VisitorScene, "policy" | "state" | "people" | "personaId"> & {
  act: Pick<
    VisitorScene["act"],
    "principalId" | "worldMembershipId" | "personaId" | "spaceId" | "senses"
  >;
  things: readonly Pick<
    VisitorScene["things"][number],
    "id" | "objectId" | "name" | "held" | "entity"
  >[];
}): VisitorOffer[] {
  if (!policy.playerNeeds) return [];
  const person = actingHolder(act);
  const body = visitorsOf(state).body(act);
  const needs = body?.needs;
  const resident = person.kind === "character";
  const meters = resident ? findEntity(state.entities, person.objectId)?.actor?.meters : undefined;
  if (!resident && (!needs || needs.diedBy || !body.spaceId || body.steppedOut)) return [];
  const selected = body && playerProfile(policy, state, body)?.needs;
  const offers: VisitorOffer[] = [];
  for (const { id, objectId, name, held, entity } of things) {
    if (!held || isAsh(state, objectId)) continue;
    if (needs) {
      const kind = needs.worn.includes(objectId) ? "remove" : "wear";
      const action = { kind, objectId } as const;
      if (canDressPlayer(state, policy, act, objectId, kind === "wear"))
        offers.push(offer({ kind, objectId: id }, kind + " " + name, CARE, { action }));
    }
    const supply = usableResource(state, entity);
    if (
      heldForSomeone(state, objectId) ||
      !supply?.quantity ||
      usableCondition(state, entity)?.consumed
    )
      continue;
    const kind =
      supply.kind === "food" &&
      (resident
        ? meters?.some((m) => m.relief === "food")
        : selected?.includes("food") !== false && needs?.hunger)
        ? "eat"
        : supply.kind === "water" &&
            (resident
              ? meters?.some((m) => m.relief === "water")
              : selected?.includes("water") !== false && needs?.thirst)
          ? "drink"
          : undefined;
    if (kind && !consentDenial(policy, state, { ...act, resident }, [objectId]))
      offers.push(
        offer({ kind, objectId: id }, kind + " from " + name, CARE, {
          action: { kind, objectId },
        }),
      );
  }
  if (
    needs &&
    (needs.illness || (needs.injury && !needs.injury.lasting)) &&
    localPlayer(state, act, personaId) &&
    hasTreatment(state, policy, act, act)
  )
    offers.push(
      offer({ kind: "treat", personaId }, "treat myself", CARE, {
        action: { kind: "treat", personaId },
      }),
    );
  for (const { id, name } of people) {
    if (id === personaId) continue;
    const target = localPlayer(state, act, id);
    const signs = target && observePlayer(state, policy, act, target);
    if (!signs) continue;
    const add = (kind: "observe" | "treat", verb: string) => {
      const action = { kind, personaId: id };
      offers.push(offer(action, verb + " " + name, CARE, { action }));
    };
    add("observe", "look at");
    if (
      target &&
      !signs.dead &&
      (signs.ill || signs.injured) &&
      hasTreatment(state, policy, act, target)
    )
      add("treat", "treat");
  }
  return offers;
}

export const careFamily: VisitorFamily<"care"> = {
  id: "care",
  commands: [CARE],
  events: [CARE],
  perceived: true,
  offers: offersFrom(careOffers),
  decode({ payload }) {
    const care = read(payload.action);
    if (
      !care ||
      ("agree" in care && care.agree.some((term) => term !== "harm" && term !== care.kind))
    )
      return;
    const confirmation = confirmationOf(payload);
    if (
      (confirmation && !["fatal", "lasting", "eat", "drink"].includes(care.kind)) ||
      !holdsOnly(payload, "action", ...Object.keys(confirmation ?? {}))
    )
      return;
    return joined({ care, ...confirmation });
  },
  run(act, { care: requested, confirmCommandId }) {
    const { state, policy, eventId } = act;
    if (requested.kind === "harm-agreement") {
      if (act.standingRoles || !isHarmChoice(act.request.command)) return unavailable("no-harm");
      const result = chooseHarm(state, policy, act, requested.choice, eventId);
      if (!result.ok) return { ...refused(result), visitorDenial: "policy-denied" };
      const terms = result.digest;
      return act.append(
        CARE,
        { action: requested, ...(terms && { terms }) },
        { receipt: { actText: "You updated your agreement about harm." } },
      );
    }
    let care = requested;
    if ("objectId" in requested) {
      const held = visitorInventory(act.current.possessions, act.personaId);
      const matches = held.filter((id) => {
        const item = visitorItemById(policy, id);
        return item && visitorHandle(policy, item) === requested.objectId;
      });
      if (!held.includes(requested.objectId) && matches.length === 1)
        care = { ...requested, objectId: matches[0]! };
    }
    const { wellbeing } = act.behavior.policy;
    const meal = care.kind === "eat" || care.kind === "drink";
    if (
      (care.kind === "eat" || care.kind === "drink") &&
      visitorInventory(act.current.possessions, act.personaId).includes(care.objectId) &&
      heldForSomeone(state, care.objectId)
    )
      return refused(keptDenial);
    const person = actingHolder(act);
    if (person.kind === "character" && care.kind !== "observe" && care.kind !== "treat") {
      const eater = findEntity(state.entities, person.objectId);
      if (!policy.playerNeeds || !eater?.actor) return unavailable("unreachable");
      if (care.kind === "condition") return act.append(CARE, { action: care });
      if (care.kind !== "eat" && care.kind !== "drink") return unavailable("unreachable");
      const food = findEntity(state.entities, care.objectId);
      if (
        food?.heldBy?.kind === "character" &&
        food.heldBy.objectId === person.objectId &&
        isAsh(state, food.objectId)
      )
        return refused({ code: "unusable", reason: burnedReason });
      const supply = usableResource(state, food);
      const eating = care.kind === "eat";
      if (
        !food ||
        !supply?.quantity ||
        supply.kind !== (eating ? "food" : "water") ||
        usableCondition(state, food)?.consumed ||
        food.heldBy?.kind !== "character" ||
        food.heldBy.objectId !== person.objectId ||
        consentDenial(policy, state, { ...act, resident: true }, [care.objectId])
      )
        return unavailable("unreachable");
      const meter = eater.actor.meters.find((m) => m.relief === supply.kind);
      if (meter?.reliefPerUnit === undefined) return unavailable("unreachable");
      const serving = {
        relief: meter.reliefPerUnit,
        ...(meter.urgent !== undefined && { urgent: meter.urgent }),
      };
      const events = mealRelief(
        state,
        act.behavior.policy,
        eater,
        care.objectId,
        serving.relief,
        eating ? "hunger" : "thirst",
      );
      if (!events?.length) return unavailable("unreachable");
      const lifecycle = causedEvents(act, state, [
        {
          type: "resource.consumed",
          payload: {
            objectId: care.objectId,
            kind: supply.kind,
            quantity: 1,
            consumerId: person.objectId,
          },
        },
        ...events,
      ]);
      return act.append(
        CARE,
        { action: care, serving },
        {
          lifecycle,
          changed: followed(state, lifecycle),
          remaining: act.locked.document.schedules,
        },
      );
    }
    const urgent = care.kind === "eat" ? wellbeing?.urgentHunger : wellbeing?.urgentThirst;
    const serving =
      meal && wellbeing
        ? {
            relief:
              (care.kind === "eat"
                ? wellbeing.hungerReliefPerUnit
                : wellbeing.thirstReliefPerUnit) ?? PLAIN_FEEDS,
            ...(urgent !== undefined && { urgent }),
          }
        : undefined;
    if (care.kind === "treat" && care.personaId !== act.personaId) {
      const target = localPlayer(state, act, care.personaId);
      if (!target || !observePlayer(state, policy, act, target)) return unavailable("unreachable");
    }
    // Preview with the terms this player would accept. Only a matching receipt
    // lets those terms reach the journal in place of the original request.
    const lasting =
      care.kind === "lasting" &&
      (confirmCommandId !== undefined ||
        !care.agree.includes("harm") ||
        !care.agree.includes("lasting"))
        ? confirming(
            act,
            { care, head: act.locked.coveredHeadSequence.toString() },
            confirmCommandId !== undefined,
          )
        : undefined;
    if (lasting) {
      if (!lasting.matches()) return lasting.mismatch();
      care = { kind: "lasting", agree: ["harm", "lasting"] };
    }
    // Freeze the audience before the fall can move the player or put out a light.
    const witnesses = () => {
      if (care.kind !== "fatal" || !act.perception) return {};
      const { seen } = visitorAudience(state, act.spaceId, act, act.perception.policy);
      return seen.length ? { fall: { spaceId: act.spaceId, observers: seen } } : {};
    };
    const setback = care.kind === "fatal" ? policy.playerNeeds?.setback : undefined;
    const departing = !!setback && outOfPlace(act.behavior.policy, state, setback.wakeSpaceId);
    const recovery = setback && {
      ...(departing && { departing }),
      setback,
      wakeFrameId: frameOf(act.installed, setback.wakeSpaceId as SpaceId),
    };
    let places: ReturnType<typeof observedMove> | undefined;
    const payload = (warning?: string) => ({
      action: care,
      ...(serving && { serving }),
      ...recovery,
      ...(places && { places }),
      ...witnesses(),
      ...(warning && { warning, confirmCommandId }),
      ...(care.kind === "fatal" && policy.playerNeeds?.finalDeath && { finalDeath: true }),
    });
    const decide = (warning?: string) =>
      decideBodyAction(
        state,
        policy,
        act,
        care,
        eventId,
        warning,
        serving ?? recovery?.wakeFrameId,
        departing,
      );
    const result = decide();
    if (result.ok && lasting && !confirmCommandId)
      return lasting.warn(
        "This will leave you with a lasting injury that treatment cannot heal. Continue?",
      );
    if (result.ok && (care.kind === "eat" || care.kind === "drink")) {
      const last = confirming(act, { care }, confirmCommandId !== undefined).usingUp([
        { objectId: care.objectId, quantity: 1 },
      ]);
      if (last) return last;
    }
    let warning: string | undefined;
    if (!result.ok) {
      if (result.code === "not-yours" || result.code === "unusable") return refused(result);
      if (result.code !== "confirm-fatal") return unavailable(result.code);
      const confirm = confirming(
        act,
        { care, warning: result.warning, head: act.locked.coveredHeadSequence.toString() },
        confirmCommandId !== undefined,
      );
      if (!confirmCommandId) {
        const body = visitorsOf(state).body(act)!;
        const texts = playerDangerWarnings(undefined, body, policy.playerNeeds?.dangers);
        return confirm.warn(
          [...texts, consequence(act, setback)].join(" "),
          fatalScene(state, act, act.locked.coveredHeadSequence),
        );
      }
      if (
        !confirm.matches() &&
        act.locked.inheritedFatalScene !== fatalScene(state, act, act.locked.coveredHeadSequence)
      )
        return confirm.mismatch();
      warning = result.warning;
      // Recovery can refuse if retained possessions cannot travel to the wake room.
      if (recovery) {
        const confirmed = decide(warning);
        if (!confirmed.ok) return unavailable(confirmed.code);
        if (departing) {
          const spaceId = recovery.setback.wakeSpaceId as SpaceId;
          const fromSpaceId = visitorsOf(state).body(act)!.spaceId!;
          return crossPlaces(
            { ...act, spaceId },
            { kind: "moved", fromSpaceId, spaceId, exit: "" },
            {
              state: confirmed.state,
              payload: payload(warning),
            },
          );
        }
        places = observedMove(
          policy,
          act,
          state,
          confirmed.state,
          act.spaceId,
          recovery.setback.wakeSpaceId as SpaceId,
          "from-body",
        );
      }
    }
    if (care.kind === "observe") {
      const target = localPlayer(state, act, care.personaId);
      const signs = target && observePlayer(state, policy, act, target);
      if (!target || !signs) return unavailable("unreachable");
      const observation = visiblePlayerFacts(state, policy, act, actingHolder(act), target)
        .map(({ words }) => words)
        .join(" ");
      const worn = signs.worn.flatMap((id) => {
        const item = visitorItemById(policy, id);
        return item ? [visitorHandle(policy, item)] : [];
      });
      return act.append(
        CARE,
        { action: care },
        { receipt: { signs: { ...signs, worn }, observation } },
      );
    }
    if (care.kind === "condition") {
      return act.append(
        CARE,
        { action: care },
        {
          receipt: {
            actText: "You checked your condition.",
            condition: playerCondition(state, act.behavior.policy, act, policy),
          },
        },
      );
    }
    const actText =
      "objectId" in care
        ? `You ${{ wear: "put on", remove: "took off", eat: "ate", drink: "drank from" }[care.kind]} ${actThing(act, care.objectId)}.`
        : {
            treat: "You treated the injury.",
            injure: "You suffered an injury.",
            lasting: "You suffered a lasting injury.",
            fatal: "You fell.",
          }[care.kind];
    const recorded = payload(warning);
    const append = act.append(
      CARE,
      recorded,
      // Fold the fact from the locked state so stock changes publish a delta and death ends offers.
      { ...(meal || care.kind === "fatal" ? { changed: state } : {}), receipt: { actText } },
    );
    return recorded.fall ? act.perceiveEvents(append) : append;
  },
  recover(event) {
    if (!isRecord(event.payload) || !("fall" in event.payload)) return;
    const { fall, action } = event.payload;
    const actorId = event.attribution?.personaId;
    if (
      !actorId ||
      !isRecord(action) ||
      action.kind !== "fatal" ||
      !isRecord(fall) ||
      typeof fall.spaceId !== "string" ||
      !isStringArray(fall.observers)
    )
      throw new PartitionStateIntegrityError("malformed-document");
    const { spaceId, observers } = fall;
    return atRecordedTime(event, (state, policy, options) =>
      perceiveVisitorSpeech(
        state,
        {
          type: CARE,
          eventId: event.eventId,
          commandId: event.commandId,
          actorId,
          spaceId,
          observers: observers.map((observerId) => ({
            observerId,
            modality: "sight",
            reasonCode: "space-contents",
          })),
        },
        policy,
        options,
      ),
    );
  },
  facts: {
    [CARE]: (state, event) => {
      const payload = event.payload;
      if (!isRecord(payload)) throw new PartitionStateIntegrityError("malformed-document");
      const { warning, serving } = payload;
      const action = read(payload.action);
      if (
        !action ||
        ((action.kind === "eat" || action.kind === "drink") && !isServing(serving)) ||
        (action.kind === "fatal" &&
          (typeof warning !== "string" || typeof payload.confirmCommandId !== "string"))
      )
        throw new PartitionStateIntegrityError("malformed-document");
      if (action.kind === "condition" || action.kind === "observe") return state;
      if (action.kind === "harm-agreement") {
        const { terms } = payload;
        if (action.choice === "withdraw" && terms !== undefined)
          throw new PartitionStateIntegrityError("malformed-document");
        const result = replayHarmChoice(
          state,
          visitorOf(event.attribution),
          action.choice,
          decodeOpaqueId(event.eventId, "EventId"),
          typeof terms === "string" ? terms : undefined,
        );
        if (!result.ok) throw new PartitionStateIntegrityError("malformed-document");
        return result.state;
      }
      // A resident's meal is folded from the stock and needs events that follow it.
      if (
        (action.kind === "eat" || action.kind === "drink") &&
        actingHolder(visitorOf(event.attribution)).kind === "character"
      )
        return state;
      const recovery = recordedRecovery(payload, action);
      // Replay uses the choices accepted at this event, independent of later pack edits.
      const decide = (confirmed?: string) =>
        decideBodyAction(
          state,
          {
            playerNeeds:
              "objectId" in action
                ? { clothing: [action.objectId] }
                : recovery
                  ? { setback: recovery.setback }
                  : {},
            ...("agree" in action && { harm: true }),
          },
          visitorOf(event.attribution),
          action,
          decodeOpaqueId(event.eventId, "EventId"),
          confirmed,
          recovery?.wakeFrameId ?? (isServing(serving) ? serving : undefined),
          payload.departing === true,
        );
      // The warning was matched when the player confirmed it, before anything that followed the act.
      const asked = decide();
      const next =
        !asked.ok && asked.code === "confirm-fatal" && warning ? decide(asked.warning) : asked;
      if (!next.ok) throw new PartitionStateIntegrityError("malformed-document");
      return recovery
        ? rememberPlacement(next.state, visitorOf(event.attribution), payload.places)
        : next.state;
    },
  },
};
