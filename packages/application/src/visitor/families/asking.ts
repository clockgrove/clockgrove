import { decodeOpaqueId, type ObjectId, type WorldPersonaId } from "@clockgrove/contracts";
import {
  characterHolder,
  createWorldState,
  findEntity,
  isCharacter,
  leaveTracks,
  type WorldPromise,
} from "@clockgrove/domain";
import {
  type AskedAct,
  bodyKind,
  DEFAULT_RELATIONSHIP_POLICY,
  decideAskedAct,
  decideVisitorAction,
  deedReply,
  heldByCharacter,
  knownTo,
  resolveVisitorTarget,
  usableProperty,
  usesVisitorHandles,
  visitorDark,
  visitorItem,
  visitorItemById,
  walkMarks,
} from "@clockgrove/kernel";
import { answeredNo, heldBy, refused, settling, stayingToHelp, type VisitorAct } from "../act.js";
import { causedEvents, followed } from "../causing.js";
import { confirmFalls, confirming, confirmMove, withoutConfirmation } from "../confirming.js";
import { beforeDamage, damageNotices, recordedDamage } from "../damage.js";
import { actsOfMove, askerAppearance, deedOfUse, perceivingActs, perceivingUse } from "../deeds.js";
import { VISITOR_MOBILITY, VISITOR_SENSE, VISITOR_TRANSITION, VISITOR_USE } from "../events.js";
import { endExchanges } from "../exchanges.js";
import type { VisitorFamily, VisitorPayload } from "../family.js";
import { actThing } from "../handling.js";
import {
  afterSupportChange,
  damageContact,
  frameOf,
  giftDiscovery,
  giftPasses,
  guardedPickup,
  installedMap,
  type MobilityPayload,
  mobilityWitnesses,
  publicVisitorInventory,
  receiptObserver,
  settlingGone,
  settlingWhoLeft,
} from "../mobility.js";
import { exitDestinations } from "../names.js";
import {
  already,
  carriedFinds,
  movable,
  namedApart,
  offer,
  offersFrom,
  type VisitorOffer,
} from "../offers.js";
import { holdsOnly, isRecord, joined, textsIn } from "../reading.js";
import { worked } from "../working.js";

const VISITOR_ASK = "visitor.ask";

declare module "../family.js" {
  interface VisitorFamilies {
    asking: { readonly asked: { readonly characterId: ObjectId; readonly act: AskedAct } };
  }
}

const USES = ["strike", "pry", "open", "consume"] as const;

function decodeAsked(value: unknown): AskedAct | undefined {
  if (!isRecord(value)) return undefined;
  const { kind, exit, objectId, toolId, targetId, recipient } = value;
  const has = (...fields: string[]) =>
    Object.keys(value).length === fields.length + 1 && fields.every((field) => field in value);
  const thing = (id: unknown) => decodeOpaqueId(id, "ObjectId");
  switch (kind) {
    case "go":
      return has("exit") && typeof exit === "string" ? { kind, exit } : undefined;
    case "light":
    case "extinguish":
    case "take":
    case "drop":
      return has("objectId") ? { kind, objectId: thing(objectId) } : undefined;
    case "use": {
      const use = USES.find((each) => each === value.use);
      return has("toolId", "targetId", "use") && use
        ? { kind, toolId: thing(toolId), targetId: thing(targetId), use }
        : undefined;
    }
    case "teach":
      return has("knowHow") && typeof value.knowHow === "string"
        ? { kind, knowHow: value.knowHow }
        : undefined;
    case "give":
      if (!has("objectId", "recipient") || !isRecord(recipient)) return undefined;
      if (Object.keys(recipient).length !== 2) return undefined;
      if (recipient.kind === "persona")
        return {
          kind,
          objectId: thing(objectId),
          recipient: {
            kind: "persona",
            personaId: decodeOpaqueId(recipient.personaId, "WorldPersonaId"),
          },
        };
      return recipient.kind === "character"
        ? {
            kind,
            objectId: thing(objectId),
            recipient: { kind: "character", objectId: thing(recipient.objectId) },
          }
        : undefined;
    default:
      return undefined;
  }
}

/**
 * The asked act with every thing it names found: one lying here or held by the asker as the asker
 * finds it, and one in the character's own hands by the name the asker would know it by.
 */
function findNamed(act: VisitorAct, character: ObjectId, asked: AskedAct) {
  const { policy, current, spaceId, senses } = act;
  if (!usesVisitorHandles(policy) || asked.kind === "go" || asked.kind === "teach")
    return { ok: true, asked } as const;
  let missing: { readonly ok: false; readonly code: string; readonly reason: string } | undefined;
  const lit = !visitorDark(policy, spaceId, current.state, senses);
  const exposed = carriedFinds(act);
  const find = (id: ObjectId, inHand = false): ObjectId => {
    if (inHand)
      for (const { objectId, holder } of current.possessions) {
        if (holder.kind !== "character" || holder.objectId !== character) continue;
        const item = visitorItemById(policy, objectId);
        const view = exposed.get(objectId) ?? (item && visitorItem(policy, act, item, lit));
        if (view && (view.id === id || view.name === id)) return objectId;
      }
    const found = resolveVisitorTarget(policy, current, act, id);
    if (found.ok) return found.objectId;
    missing ??= found;
    return id;
  };
  const named: AskedAct =
    asked.kind === "use"
      ? { ...asked, toolId: find(asked.toolId, true), targetId: find(asked.targetId) }
      : asked.kind === "take"
        ? { ...asked, objectId: find(asked.objectId) }
        : asked.kind === "give" && asked.recipient.kind === "character"
          ? {
              ...asked,
              objectId: find(asked.objectId, true),
              recipient: { kind: "character", objectId: find(asked.recipient.objectId) },
            }
          : { ...asked, objectId: find(asked.objectId, true) };
  return missing ?? ({ ok: true, asked: named } as const);
}

/** The act as the world's rules and the character decide it, all it names found. */
function judge(
  act: VisitorAct,
  presentPersonas: readonly WorldPersonaId[],
  characterId: ObjectId,
  asked: AskedAct,
  map = installedMap(act.installed),
) {
  const { installed, current, personaId, spaceId, senses, eventId } = act;
  // The way must be one the asker could take: dark, closed and missing ones are refused as to them.
  const way =
    asked.kind === "go"
      ? decideVisitorAction(map, spaceId, { kind: "move", exit: asked.exit }, act)
      : undefined;
  if (way && !way.ok) return { decided: way };
  const { roles } = act.request.authorityDecision.inputs;
  const { contact } = damageContact(act);
  const decided = decideAskedAct(
    map,
    current,
    {
      spaceId,
      personaId,
      senses,
      roles,
      presentPersonas,
      ...(contact && { contact: { ...contact, actor: { objectId: characterId } } }),
    },
    characterId,
    asked,
    eventId,
    way && { spaceId: way.spaceId, frameId: frameOf(installed, way.spaceId) },
  );
  return { decided, way };
}

/**
 * Asking a character to go, take, drop, give or use something. What it does at once is recorded as
 * the act itself, naming the character; what it will do later as its promise, which the world's own
 * clock keeps; and what it declines is refused with its reason and changes nothing.
 */
export const askingFamily: VisitorFamily<"asking"> = {
  id: "asking",
  commands: [VISITOR_ASK],
  events: [VISITOR_MOBILITY, VISITOR_USE, VISITOR_SENSE],
  perceived: true,
  checksGuards: true,
  decode({ payload, installed }) {
    if (
      !installed.spaceDefinitions ||
      !holdsOnly(withoutConfirmation(payload), "characterId", "action")
    )
      return undefined;
    const act = decodeAsked(payload.action);
    return (
      act &&
      joined({ asked: { characterId: decodeOpaqueId(payload.characterId, "ObjectId"), act } })
    );
  },
  offers: offersFrom(({ act, policy, things, people, exits, words }) => {
    if (!act.installed.spaceDefinitions) return [];
    const exposed = carriedFinds(act);
    const gifted = policy.mobility?.acceptsGifts ?? [];
    const { personaId, spaceId, current } = act;
    const lit = !visitorDark(policy, spaceId, current.state, act.senses);
    const map = installedMap(act.installed);
    const present = people.map(({ id }) => decodeOpaqueId(id, "WorldPersonaId"));
    const loose = things.filter((thing) => thing.loose && !thing.held);
    const lying = loose.filter(({ entity }) => movable(policy, entity) && !isCharacter(entity));
    // One who heeds no asking of a kind answers all of it alike, so only what they heed is listed.
    return things.flatMap((character) => {
      const heeds = character.item.manner?.heeds;
      if (!heeds?.length || !isCharacter(character.entity)) return [];
      const ask = (asked: AskedAct, told: object, action: object, says: string): VisitorOffer[] => {
        if (!heeds.includes(asked.kind)) return [];
        const { decided } = judge(act, present, character.objectId, asked, map);
        // A no of their own is an answer to hear; what the world or their body forbids is not open.
        if (!decided.ok && (decided.code !== "declined" || "unable" in decided)) return [];
        return [
          offer(
            { kind: "ask", characterId: character.id, act: asked.kind, ...told },
            `ask ${character.name} to ${says}`,
            VISITOR_ASK,
            { characterId: character.id, action: { kind: asked.kind, ...action } },
          ),
        ];
      };
      const hands = current.possessions.flatMap(({ objectId, holder }) => {
        if (holder.kind !== "character" || holder.objectId !== character.objectId) return [];
        const view = exposed.get(objectId) ?? namedApart(policy, act, objectId, lit);
        return view ? [{ ...view, objectId }] : [];
      });
      // Ordinary possessions need no loose target in the room.
      const unseen = (offers: VisitorOffer[]) =>
        offers.map((one) => ({ ...one, unseen: true }) as const);
      const receivers = [
        ...[{ id: personaId, name: "you" }, ...people.filter(({ id }) => id !== personaId)].map(
          ({ id, name }) => {
            const personaId = decodeOpaqueId(id, "WorldPersonaId");
            const recipient = { kind: "persona", personaId } as const;
            return { id, name, recipient, named: recipient };
          },
        ),
        ...things
          .filter((one) => one !== character && gifted.includes(one.objectId))
          .map(({ id, name, objectId }) => {
            const recipient = { kind: "character", objectId } as const;
            return { id, name, recipient, named: { ...recipient, objectId: id } };
          }),
      ];
      return [
        ...loose.flatMap(({ id, objectId, item, name }) => {
          if (!usableProperty(act.state, item, "light")) return [];
          const kind = act.senses.burning.includes(objectId) ? "extinguish" : "light";
          const choices = ask(
            { kind, objectId },
            { thingId: id },
            { objectId: id },
            `${kind} ${name}`,
          );
          if (words && choices.length) {
            const repeat = kind === "light" ? "extinguish" : "light";
            choices.push(
              already(
                { kind: "ask", characterId: character.id, act: repeat, thingId: id },
                `ask ${character.name} to ${repeat} ${name}`,
                VISITOR_ASK,
                repeat === "light" ? "It is already burning." : "It is not lit.",
              ),
            );
          }
          return choices;
        }),
        ...exits.flatMap(({ name: exit }) =>
          ask({ kind: "go", exit }, { exit }, { exit }, `go ${exit}`),
        ),
        ...knownTo(policy, act.state, characterHolder(character.objectId)).flatMap(
          ({ id: knowHow, name }) =>
            ask({ kind: "teach", knowHow }, { knowHow }, { knowHow }, `teach you ${name}`),
        ),
        ...lying.flatMap(({ id, name, objectId }) => {
          const choices = ask(
            { kind: "take", objectId },
            { thingId: id },
            { objectId: id },
            `take ${name}`,
          );
          if (words && choices.length)
            choices.push(
              already(
                { kind: "ask", characterId: character.id, act: "drop", thingId: id },
                `ask ${character.name} to put down ${name}`,
                VISITOR_ASK,
                `${character.name} is not carrying that.`,
              ),
            );
          return choices;
        }),
        ...[...hands, ...loose].flatMap((tool, at) =>
          (usableProperty(act.state, tool.item, "toolUses") ?? []).flatMap((use) =>
            loose.flatMap((target) => {
              const targetUses = usableProperty(act.state, target.item, "targetUses");
              const visitorUses = usableProperty(act.state, target.item, "visitorUses");
              if (target.objectId === tool.objectId) return [];
              if (!targetUses?.includes(use) || !visitorUses?.includes(use)) return [];
              const operands = { toolId: tool.id, targetId: target.id, use };
              const uses = ask(
                { kind: "use", toolId: tool.objectId, targetId: target.objectId, use },
                { thingId: tool.id, targetId: target.id, use },
                operands,
                `${use} ${target.name} with ${tool.name}`,
              );
              return at < hands.length ? unseen(uses) : uses;
            }),
          ),
        ),
        ...hands.flatMap(({ id, name, objectId }) =>
          unseen([
            ...ask(
              { kind: "drop", objectId },
              { thingId: id },
              { objectId: id },
              `put down ${name}`,
            ),
            ...(words && heeds.includes("drop")
              ? [
                  already(
                    { kind: "ask", characterId: character.id, act: "take", thingId: id },
                    `ask ${character.name} to take ${name}`,
                    VISITOR_ASK,
                    exposed.has(objectId)
                      ? `${character.name} is already carrying that.`
                      : "That is out of reach.",
                  ),
                ]
              : []),
            ...receivers.flatMap((to) =>
              ask(
                { kind: "give", objectId, recipient: to.recipient },
                { thingId: id, toId: to.id },
                { objectId: id, recipient: to.named },
                `give ${name} to ${to.name}`,
              ),
            ),
          ]),
        ),
      ];
    });
  }),
  reads({ payload }, place) {
    if (place.world.structure) return;
    const exit = isRecord(payload.action) && payload.action.exit;
    return { named: textsIn(payload), spaces: exitDestinations(place, exit) };
  },
  run(act, { asked }) {
    const { state, installed, current, personaId, spaceId, commandId } = act;
    const held = heldBy(act);
    if (!held.ok) return held.refusal;
    let characterId = asked.characterId;
    if (usesVisitorHandles(act.policy)) {
      const found = resolveVisitorTarget(act.policy, current, act, characterId);
      if (!found.ok) return refused(found);
      characterId = found.objectId;
    }
    const named = findNamed(act, characterId, asked.act);
    if (!named.ok) return refused(named);
    const { decided, way } = judge(act, held.holdings.presentPersonas, characterId, named.asked);
    if (decided.ok && named.asked.kind === "go") {
      const staying = stayingToHelp(act, characterId, asked.characterId);
      if (staying) return staying;
    }
    const encounters = act.locked.encounters;
    const deeds = act.perception?.policy.deeds;
    if ((decided.ok || decided.code === "declined") && deeds && encounters?.beliefs.length) {
      const reason = deedReply(
        {
          ...encounters,
          holderId: characterId,
          personId: personaId,
          deeds,
          at: Number(state.simulationTime),
          policy: act.perception?.relationships ?? DEFAULT_RELATIONSHIP_POLICY,
        },
        askerAppearance(act, characterId),
      );
      if (reason) return answeredNo(act, asked.characterId, { code: "declined", reason });
    }
    if (!decided.ok) return answeredNo(act, asked.characterId, decided);
    if (named.asked.kind === "take") {
      const denial = guardedPickup(act, named.asked.objectId, characterId);
      if (denial) return denial;
    }
    if (decided.outcome === "used" && decided.transition.use === "consume") {
      const denial = guardedPickup(act, decided.transition.targetId, characterId);
      if (denial) return denial;
    }
    const who = actThing(act, characterId, true);
    if (decided.outcome === "switch") {
      if (
        (asked.act.kind !== "light" && asked.act.kind !== "extinguish") ||
        named.asked.kind !== asked.act.kind
      )
        throw new Error("Only a light request can produce a switch");
      // Settlement resolves the asker’s public operand again against the locked state.
      return act.append(VISITOR_SENSE, null, {
        settlement: {
          ...settling(act),
          action: { kind: asked.act.kind, target: asked.act.objectId },
          asked: characterId,
          processes: act.behavior.policy.processes,
        },
        receipt: {
          actText: `${who} ${asked.act.kind === "light" ? "lit" : "put out"} ${actThing(act, named.asked.objectId)} for you.`,
          answer: { characterId: asked.characterId, outcome: "done" },
        },
      });
    }
    if (decided.outcome === "later") {
      const promise: WorldPromise = {
        promiseId: commandId,
        promisorId: characterId,
        recipientId: decodeOpaqueId(personaId, "ObjectId"),
        text: decided.reason,
        createdAt: state.simulationTime,
        deadline: decided.deadline,
        task: {
          kind: "go",
          exit: decided.exit,
          spaceId: way!.spaceId,
          frameId: frameOf(installed, way!.spaceId),
          carried: decided.carried,
          inside: decided.inside,
          led: decided.led,
        },
      };
      const next = createWorldState({
        ...state,
        promises: [...(state.promises ?? []), promise].sort((a, b) =>
          a.promiseId < b.promiseId ? -1 : 1,
        ),
        revision: state.revision + 1n,
      });
      return act.append(VISITOR_TRANSITION, null, {
        lifecycle: causedEvents(act, state, [{ type: "social.promised", payload: promise }]),
        changed: next,
        remaining: act.locked.document.schedules,
        receipt: {
          answer: {
            characterId: asked.characterId,
            outcome: "later",
            reason: decided.reason,
            at: decided.deadline.toString(),
          },
        },
      });
    }
    if (decided.outcome === "taught") {
      const lifecycle = causedEvents(act, state, decided.events);
      return act.append(VISITOR_TRANSITION, null, {
        lifecycle,
        changed: followed(state, lifecycle),
        remaining: act.locked.document.schedules,
        receipt: {
          answer: { characterId: asked.characterId, outcome: "done" },
          actText: `${who} taught you a new skill.`,
          learned: decided.events.map(({ payload: { knowHow } }) => knowHow),
        },
      });
    }
    const effects = decided.outcome === "moved" ? decided.effects : undefined;
    const map = installedMap(installed);
    const result = effects
      ? ({
          ok: true,
          state: decided.state,
          notices: damageNotices(map, state, decided.state, effects.changes, act.senses, act),
        } as const)
      : afterSupportChange(
          act,
          decided.state,
          decided.outcome === "used" ? act.current.possessions : decided.possessions,
          act.eventId,
          decided.outcome === "used" && decided.transition.condition?.broken
            ? decided.transition.targetId
            : undefined,
        );
    if (!result.ok) return refused(result);
    const dropped = effects && named.asked.kind === "drop" && named.asked.objectId;
    const broken = dropped
      ? result.notices.find(({ change }) => change.objectId === dropped && change.to === "broken")
      : undefined;
    const requested = act.request.command.payload as VisitorPayload;
    const confirmed = "confirmCommandId" in requested;
    const warning =
      decided.outcome === "used"
        ? confirming(act, withoutConfirmation(requested), confirmed).warning(
            decided.transition.targetId,
            decided.transition.condition,
            { use: decided.transition.use },
            result.notices,
          )
        : effects
          ? confirmMove(act, result.notices, broken?.change.objectId)
          : confirmFalls(act, result.notices);
    if (warning) return warning;
    const next = createWorldState({ ...result.state, revision: state.revision + 1n });
    const person = characterHolder(characterId);
    const stamp = {
      asked: characterId,
      revision: next.revision.toString(),
      simulationTime: next.simulationTime.toString(),
    };
    const receipt = { answer: { characterId: asked.characterId, outcome: "done" } };
    if (decided.outcome === "used") {
      const deed = deedOfUse({ ...act, after: next }, decided.transition, characterId);
      const append = worked(act, person, decided.transition).append(
        VISITOR_USE,
        {
          ...(deed && { deed }),
          ...decided.transition,
          ...(confirmed && { confirmed: true }),
          ...stamp,
        },
        {
          settlement: { ...settling(act), action: { kind: "ask", after: next } },
          ...(result.notices.length ? settlingGone(act, next) : { changed: next }),
          notices: result.notices,
          receipt: {
            ...receipt,
            actText: `${who} used ${actThing(act, decided.transition.toolId!)} on ${actThing(act, decided.transition.targetId)} for you.`,
            ...(decided.transition.lost && { lost: decided.transition.lost }),
          },
        },
      );
      return result.notices.length ? act.perceiveEvents(append) : perceivingUse(act, append, next);
    }
    const { action, possessions } = decided;
    const evidence = {
      kind: action.kind,
      objectIds: [...decided.objectIds],
      versions: decided.versions,
    };
    // Taking something up is recorded as being given it, but it is the taking that others see.
    const done =
      named.asked.kind === "take"
        ? ({ kind: "pickup", objectId: named.asked.objectId } as const)
        : action;
    const giver = { kind: "character", objectId: characterId } as const;
    const actText =
      done.kind === "crossSpace"
        ? `${who} went through ${done.exit}.`
        : `${who} ${done.kind === "pickup" ? "picked up" : done.kind === "drop" ? "put down" : "handed over"} ${actThing(act, done.objectId)}.`;
    const passes = giftPasses(state, act.behavior.policy, giver, action);
    const marks =
      action.kind === "crossSpace" && action.exit
        ? walkMarks(
            installedMap(installed),
            state,
            { kind: "moved", fromSpaceId: spaceId, spaceId: action.spaceId, exit: action.exit },
            bodyKind(findEntity(state.entities, characterId)!),
            heldByCharacter(current.possessions, characterId),
          )
        : {};
    const payload: MobilityPayload = {
      ...marks,
      ...(done.kind !== "crossSpace" &&
        actsOfMove({ ...act, after: next }, held, done, characterId)),
      ...giftDiscovery(act.policy, held.holdings, action),
      ...(passes.length > 0 && { passes }),
      ...evidence,
      ...(action.kind !== "crossSpace" &&
        state.structure?.some((p) => p.build && p.id === action.objectId) && { fitPart: true }),
      ...stamp,
      action,
      ...(broken && { prior: broken.prior }),
      ...(effects &&
        (effects.harm || effects.changes.length || decided.state.structure !== state.structure) && {
          damage: recordedDamage(effects, act),
        }),
      ...mobilityWitnesses(act, broken ? beforeDamage(next, broken) : next, spaceId, action),
      spaceId,
      personaId,
    };
    const left = settlingWhoLeft(act, {
      ok: true,
      evidence,
      next: leaveTracks(next, marks.tracks),
      inventory: publicVisitorInventory(
        act.policy,
        { state: next, possessions },
        spaceId,
        receiptObserver(act, action, payload.learnedBy),
      ),
      payload,
    });
    const gone = result.notices.length > 0 && settlingGone(act, left.movement.next, left.lifecycle);
    const settled = gone
      ? {
          movement: { ...left.movement, next: gone.changed },
          ...(gone.lifecycle && { lifecycle: gone.lifecycle, remaining: gone.remaining }),
        }
      : left;
    const doing = named.asked.kind === "take" ? worked(act, person) : act;
    const append = doing.append(VISITOR_TRANSITION, null, {
      ...settled,
      notices: result.notices,
      ...(action.kind === "crossSpace" &&
        endExchanges(act, settled.movement.next, {
          gone: settled.movement.payload.objectIds,
          earlier: settled.lifecycle,
        })),
      ...(settled.remaining && { remaining: settled.remaining }),
      settlement: { ...settling(act), action: { kind: "ask", after: settled.movement.next } },
      receipt: { ...receipt, actText },
    });
    return result.notices.length
      ? act.perceiveEvents(append)
      : perceivingActs(act, append, settled.movement.next);
  },
};
