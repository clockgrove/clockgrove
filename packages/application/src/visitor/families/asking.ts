import { decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import { createWorldState, type WorldPromise } from "@clockgrove/domain";
import {
  type AskedAct,
  commonsVisitorMap,
  decideAskedAct,
  decideVisitorAction,
  hidesVisitorItems,
  perceiveVisitorUse,
  resolveVisitorTarget,
  visitorDark,
  visitorItem,
  visitorItemById,
} from "@clockgrove/kernel";
import { heldBy, refused, settling, type VisitorAct, withPerceptions } from "../act.js";
import { causedEvents } from "../causing.js";
import { VISITOR_MOBILITY, VISITOR_TRANSITION, VISITOR_USE } from "../events.js";
import type { VisitorFamily } from "../family.js";
import {
  frameOf,
  installedMap,
  type MobilityPayload,
  mobilityWitnesses,
  publicVisitorInventory,
  settlingWhoLeft,
} from "../mobility.js";
import { holdsOnly, isRecord, joined, textsIn } from "../reading.js";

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
    case "take":
    case "drop":
      return has("objectId") ? { kind, objectId: thing(objectId) } : undefined;
    case "use": {
      const use = USES.find((each) => each === value.use);
      return has("toolId", "targetId", "use") && use
        ? { kind, toolId: thing(toolId), targetId: thing(targetId), use }
        : undefined;
    }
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
  if (!hidesVisitorItems(policy) || asked.kind === "go") return { ok: true, asked } as const;
  let missing: { readonly ok: false; readonly code: string; readonly reason: string } | undefined;
  const lit = !visitorDark(policy, spaceId, current.state, senses);
  const find = (id: ObjectId, inHand = false): ObjectId => {
    if (inHand)
      for (const { objectId, holder } of current.possessions) {
        if (holder.kind !== "character" || holder.objectId !== character) continue;
        const item = visitorItemById(policy, objectId);
        const view = item && visitorItem(policy, act, item, lit);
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

const builtMap = ({ policy, state, personaId, spaceId }: VisitorAct) =>
  commonsVisitorMap(policy, state.commons, personaId, state.simulationTime, spaceId);

/**
 * Asking a character to go, take, drop, give or use something. What it does at once is recorded as
 * the act itself, naming the character; what it will do later as its promise, which the world's own
 * clock keeps; and what it declines is refused with its reason and changes nothing.
 */
export const askingFamily: VisitorFamily<"asking"> = {
  id: "asking",
  commands: [VISITOR_ASK],
  events: [VISITOR_MOBILITY, VISITOR_USE],
  perceived: true,
  decode({ payload, installed }) {
    if (!installed.spaceDefinitions || !holdsOnly(payload, "characterId", "action"))
      return undefined;
    const act = decodeAsked(payload.action);
    return (
      act &&
      joined({ asked: { characterId: decodeOpaqueId(payload.characterId, "ObjectId"), act } })
    );
  },
  reads({ payload }, { policy, anchor, personaId, world }) {
    const named = textsIn(payload);
    const exit = isRecord(payload.action) && payload.action.exit;
    if (typeof exit !== "string" || anchor === undefined) return { named };
    const map = commonsVisitorMap(policy, world.commons, personaId, world.simulationTime, anchor);
    return {
      named,
      spaces: map.spaces
        .filter(({ id }) => id === anchor)
        .flatMap(({ exits }) => exits.filter(({ name }) => name === exit))
        .map(({ to }) => decodeOpaqueId(to, "SpaceId")),
    };
  },
  run(act, { asked }) {
    const { state, installed, current, personaId, spaceId, senses, commandId } = act;
    const held = heldBy(act);
    if (!held.ok) return held.refusal;
    let characterId = asked.characterId;
    if (hidesVisitorItems(act.policy)) {
      const found = resolveVisitorTarget(act.policy, current, act, characterId);
      if (!found.ok) return refused(found);
      characterId = found.objectId;
    }
    const named = findNamed(act, characterId, asked.act);
    if (!named.ok) return refused(named);
    const map = { ...installedMap(installed), spaces: builtMap(act).spaces };
    // The way must be one the asker could take: dark, closed and missing ones are refused as to them.
    const way =
      named.asked.kind === "go"
        ? decideVisitorAction(map, spaceId, { kind: "move", exit: named.asked.exit }, act)
        : undefined;
    if (way && !way.ok) return refused(way);
    const decided = decideAskedAct(
      map,
      current,
      {
        spaceId,
        personaId,
        senses,
        roles: act.request.authorityDecision.inputs.roles,
        presentPersonas: held.holdings.presentPersonas,
      },
      characterId,
      named.asked,
      act.eventId,
      way && { spaceId: way.spaceId, frameId: frameOf(installed, way.spaceId) },
    );
    if (!decided.ok) return refused(decided);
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
    const next = createWorldState({ ...decided.state, revision: state.revision + 1n });
    const stamp = {
      asked: characterId,
      revision: next.revision.toString(),
      simulationTime: next.simulationTime.toString(),
    };
    const receipt = { answer: { characterId: asked.characterId, outcome: "done" } };
    if (decided.outcome === "used") {
      const append = act.append(
        VISITOR_USE,
        { ...decided.transition, ...stamp },
        {
          settlement: { ...settling(act), action: { kind: "ask", after: next } },
          changed: next,
          receipt,
        },
      );
      const { targetId } = decided.transition;
      return withPerceptions(act, append, next, (perceivers, options) =>
        perceiveVisitorUse(
          next,
          { eventId: append.events[0]!.eventId, commandId, targetId, spaceId },
          perceivers,
          options,
        ),
      );
    }
    const { action, possessions } = decided;
    const evidence = {
      kind: action.kind,
      objectIds: [...decided.objectIds],
      versions: decided.versions,
    };
    const payload: MobilityPayload = {
      ...evidence,
      ...stamp,
      action,
      witnesses: mobilityWitnesses(state, spaceId),
      spaceId,
      personaId,
    };
    const settled = settlingWhoLeft(act, {
      ok: true,
      evidence,
      next,
      inventory: publicVisitorInventory(act.policy, { state: next, possessions }, spaceId, {
        personaId,
        senses,
      }),
      payload,
    });
    return act.append(VISITOR_TRANSITION, null, {
      ...settled,
      settlement: { ...settling(act), action: { kind: "ask", after: settled.movement.next } },
      receipt,
    });
  },
};
