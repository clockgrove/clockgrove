import type { EventId, ObjectId, SimTimeMs, SpaceId, SpatialFrameId } from "@clockgrove/contracts";
import {
  characterHolder,
  movementCompletionTime,
  openExchanges,
  personaHolder,
  relocated,
  withContents,
} from "@clockgrove/domain";
import { burnedReason, isAsh, usableCondition, usableProperty } from "../ash.js";
import {
  actingAs,
  busyWith,
  characterHere,
  climbDenial,
  giftDenial,
  heldByCharacter,
  LATER_MS,
  mannerOf,
  namesThing,
  onLead,
  personName,
  promisedDenial,
  residentSenses,
  staysInRoom,
} from "../characters.js";
import { moveWithDamage } from "../damage.js";
import { replayVisitorUse, visitorUseDenial, visitorUseLimit } from "../effects.js";
import type { VisitorFamily } from "../family.js";
import { passageHeld } from "../fastenings.js";
import { decideTeaching, tiredDenial } from "../know-how.js";
import { bearingDenial } from "../lifts.js";
import { visitorDark } from "../light.js";
import { bodyKind, thingName } from "../loads.js";
import type { AskedActKind, ObjectUse } from "../map.js";
import { decideVisitorMobility } from "../mobility.js";
import type { InstalledMap, MobilityAction, MobilityState } from "../possessions.js";
import { visitorItemById } from "../things.js";
import { exitDenial, heldWords } from "../ways.js";

type Recipient = Extract<MobilityAction, { kind: "give" }>["recipient"];

/** What a visitor asks a character to do. */
export type AskedAct =
  | { readonly kind: "go"; readonly exit: string }
  | { readonly kind: "light" | "extinguish"; readonly objectId: ObjectId }
  | { readonly kind: "take" | "drop"; readonly objectId: ObjectId }
  /** To teach whoever asks: the act of teaching itself, done by the character. */
  | { readonly kind: "teach"; readonly knowHow: string }
  | { readonly kind: "give"; readonly objectId: ObjectId; readonly recipient: Recipient }
  | {
      readonly kind: "use";
      readonly toolId: ObjectId;
      readonly targetId: ObjectId;
      readonly use: ObjectUse;
    };

/** Why a character could not do an act the world's rules refused it, in words about them. */
const CANNOT: Readonly<Record<string, string>> = {
  "too-much": "cannot carry that as well",
  "not-held": "is not carrying that",
  "wrong-placement": "cannot find that lying here",
  absent: "does not see them here",
  "tool-unreachable": "has no such thing at hand",
  "target-unreachable": "cannot reach that",
  "know-how": "does not know how to do that",
};

/**
 * Decides what a character does with what a visitor asks. The pack's `manner` says which acts it
 * heeds, what it keeps and what it wants; what it then does is judged as if the asker did it with
 * the character's own body, so a character is never a way round the world's rules for its visitors.
 */
export function decideAskedAct(
  policy: InstalledMap,
  current: MobilityState,
  visitor: Parameters<typeof moveWithDamage>[2],
  characterId: ObjectId,
  asked: AskedAct,
  /** The act's own event, which a mark it leaves names as its cause. */
  eventId: EventId,
  /** The space the asked exit leads to, and its frame. */
  crossing?: { readonly spaceId: SpaceId; readonly frameId: SpatialFrameId },
) {
  const { state, possessions } = current;
  const { personaId, spaceId, senses } = visitor;
  const refuse = <C extends string>(code: C, reason: string) =>
    ({ ok: false, code, reason }) as const;
  const met = characterHere(policy, state, visitor, characterId);
  if (!met.ok) return met;
  const { character } = met;
  const who = personName(policy, characterId);
  const manner = mannerOf(policy, characterId);
  const declined = (reason: string) => refuse("declined", reason);
  /** Declined because they could not, whatever they would like. */
  const unable = (reason: string) => ({ ...declined(reason), unable: true }) as const;
  const kind: AskedActKind = asked.kind;
  if (!manner?.heeds?.includes(kind)) return declined(`${who} will not do that when asked.`);
  const promised = promisedDenial(policy, state, characterId);
  if (promised) return declined(promised);
  const busy = busyWith(character);
  if (busy && kind !== "go") return declined(`${who} is ${busy}, and will not do that now.`);
  const person = characterHolder(characterId);
  if (asked.kind === "teach") {
    const taught = decideTeaching(
      policy,
      state,
      { person, spaceId, canShow: () => !visitorDark(policy, spaceId, state, senses) },
      asked.knowHow,
      personaHolder(personaId),
    );
    if (taught.ok) return { ok: true, outcome: "taught", events: taught.events } as const;
    return refuse(
      taught.code,
      taught.code === "not-known"
        ? `${who} does not know how to do that.`
        : taught.code === "already-known"
          ? "You already know that."
          : taught.reason,
    );
  }
  const bearing = bearingDenial(policy, state, characterId);
  if (bearing) return declined(bearing);
  const works = kind === "take" || (asked.kind === "use" && asked.use !== "consume");
  if (works && tiredDenial(policy, state, person)) return unable(`${who} is too tired for that.`);
  // Whoever talks with someone else finishes that before it goes; the asker may send it from their own.
  const talks = openExchanges(state).filter(
    (exchange) => exchange.actorId === characterId && exchange.personaId !== personaId,
  );

  // The character acts as a persona of its own that holds what it holds, under the asker's rules.
  const { self, theirs } = actingAs(current, characterId);
  const mover: typeof visitor = {
    ...visitor,
    personaId: self,
    presentPersonas: [...visitor.presentPersonas, personaId],
    asked: { by: personaId, body: bodyKind(character) },
  };
  const cannot = ({ code, reason }: { readonly code: string; readonly reason: string }) =>
    code === "policy-denied" || code === "not-yours" || code === "fastened"
      ? refuse(code, reason)
      : unable(`${who} ${CANNOT[code] ?? "cannot do that here"}.`);
  const back = (list: MobilityState["possessions"]): MobilityState["possessions"] =>
    list.map((held) =>
      held.holder.kind === "persona" && held.holder.personaId === self
        ? { ...held, holder: { kind: "character", objectId: characterId } }
        : held,
    );

  if (asked.kind === "light" || asked.kind === "extinguish") {
    const lamp = state.entities.find((thing) => thing.objectId === asked.objectId);
    if (!lamp || lamp.spaceId !== spaceId || lamp.heldBy || lamp.containment?.containerId)
      return unable(`${who} cannot reach that light.`);
    if (isAsh(state, asked.objectId)) return unable(burnedReason);
    if (!usableProperty(state, visitorItemById(policy, asked.objectId), "light"))
      return unable(`${who} cannot reach that light.`);
    return {
      ok: true,
      outcome: "switch",
    } as const;
  }
  if (asked.kind === "go") {
    const exit = policy.spaces
      .find(({ id }) => id === spaceId)
      ?.exits.find(({ name }) => name === asked.exit);
    if (!exit || !crossing) return refuse("no-exit", "There is no such exit here.");
    if (passageHeld(policy, state, spaceId, exit.name))
      return unable(heldWords(policy, spaceId, exit.name, { ...visitor, state, possessions }));
    if (usableCondition(state, character)?.lead) return declined(`${who} is on a lead.`);
    if (staysInRoom(policy, character)) return declined(`${who} never leaves this room.`);
    const climb = climbDenial(policy, character, exit);
    if (climb) return unable(climb);
    const action = { kind: "crossSpace", ...crossing, exit: exit.name } as const;
    const carried = heldByCharacter(possessions, characterId);
    const denied = exitDenial(state, spaceId, exit, carried, {
      person,
      who,
      ...(senses && { burning: senses.burning }),
    });
    if (denied) return unable(denied.reason);
    const laden = withContents(state.entities, [characterId, ...carried]).size > 1;
    const taken = laden
      ? decideVisitorMobility(policy, theirs, mover, action)
      : { ok: true as const, objectIds: [characterId], versions: [] };
    if (!taken.ok)
      return taken.code === "policy-denied"
        ? cannot(taken)
        : unable(`${who} cannot take that way with what they carry.`);
    const entities = relocated(state, taken.objectIds, crossing);
    if (!entities) return unable(`${who} cannot go there now.`);
    if (busy || talks.length > 0) {
      const { movement } = character;
      const walked =
        movement?.status === "active" ? movementCompletionTime(movement.segment) : undefined;
      const led = onLead(state, spaceId, carried).map(({ objectId }) => ({
        objectId,
        carried: heldByCharacter(possessions, objectId),
      }));
      const bodies = [
        characterId,
        ...carried,
        ...led.flatMap((each) => [each.objectId, ...each.carried]),
      ];
      const inside = new Set(withContents(state.entities, bodies) as ReadonlySet<ObjectId>);
      for (const id of bodies) inside.delete(id);
      const now = state.simulationTime;
      const free = walked !== undefined && walked > now ? walked : busy ? now + LATER_MS : now;
      // When the talk would lapse. One still going on then is broken off, and its player told.
      const deadline = talks.reduce((at, { until }) => (until > at ? until : at), free);
      return {
        ok: true,
        outcome: "later",
        exit: exit.name,
        reason: `${who} is ${busy ?? "talking with someone"}, and will go after that.`,
        deadline: deadline as SimTimeMs,
        carried,
        inside: [...inside].sort(),
        led,
      } as const;
    }
    return {
      ok: true,
      outcome: "moved",
      action,
      objectIds: taken.objectIds,
      versions: taken.versions,
      state: { ...state, entities },
      possessions,
    } as const;
  }

  if (asked.kind === "use") {
    const { toolId, targetId, use } = asked;
    const target = visitorItemById(policy, targetId);
    if (target?.irreversible || target?.irreversibleUses?.includes(use))
      return declined(`${who} will not do what cannot be undone.`);
    // The asker can point out what they found for this act without teaching it permanently.
    const known = residentSenses(state, characterId, self, senses?.burning ?? []);
    const pointed = senses?.discoveries.flatMap((found) =>
      found.personaId === personaId ? [{ ...found, personaId: self }] : [],
    );
    const limit = visitorUseLimit(
      policy,
      theirs,
      {
        personaId: self,
        person,
        spaceId,
        asked: { by: personaId },
        senses: {
          ...known,
          discoveries: [...known.discoveries, ...(pointed ?? [])],
          shown: [...(known.shown ?? []), ...(senses?.shown ?? [])],
        },
      },
      { toolId, targetId, use },
      eventId,
    );
    if (!limit.ok) return cannot(limit);
    const denied = visitorUseDenial(policy, state, senses, limit.previous, limit.transition);
    if (denied) return denied;
    const { personaId: _self, ...transition } = limit.transition;
    return {
      ok: true,
      outcome: "used",
      transition,
      state: replayVisitorUse(state, transition),
    } as const;
  }

  const thing = state.entities.find(({ objectId }) => objectId === asked.objectId);
  if (!thing) return unable(`${who} cannot find that here.`);
  if (asked.kind === "take") {
    const unwanted = giftDenial(policy, state, character, thing);
    if (unwanted) return declined(unwanted);
  } else if (manner.keeps && namesThing(manner.keeps, thing))
    return declined(`${who} will not part with ${thingName(policy, asked.objectId)}.`);
  const { objectId } = asked;
  const { movement: moved, damage } =
    asked.kind === "drop"
      ? moveWithDamage(policy, theirs, mover, { kind: "drop", objectId }, eventId)
      : {
          movement: decideVisitorMobility(
            policy,
            theirs,
            mover,
            asked.kind === "take" ? { kind: "pickup", objectId } : (asked as MobilityAction),
          ),
          damage: undefined,
        };
  if (!moved.ok) return moved.code === "gift-refused" ? declined(moved.reason) : cannot(moved);
  if (damage && !damage.ok) return damage;
  const after = damage ?? moved;
  return {
    ok: true,
    outcome: "moved",
    // Taking something up is recorded as being given it: from then on the character holds it.
    action:
      asked.kind === "take"
        ? ({
            kind: "give",
            objectId,
            recipient: { kind: "character", objectId: characterId },
          } as const)
        : (asked as Extract<MobilityAction, { kind: "drop" | "give" }>),
    objectIds: moved.objectIds,
    versions: moved.versions,
    state: after.state,
    possessions: back(after.possessions),
    effects: damage?.effects,
  } as const;
}

declare module "../family.js" {
  interface VisitorFamilies {
    asking: true;
  }
}

export const askingFamily: VisitorFamily<"asking"> = {
  id: "asking",
  timeless: ["ask"],
  lengths: { ask: 0 },
};
