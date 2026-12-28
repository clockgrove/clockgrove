import { decodeOpaqueId } from "@clockgrove/contracts";
import { applyOwningFact, ownerOf, parseOwningFact } from "@clockgrove/domain";
import {
  decideVisitorOwning,
  knownVisitorItem,
  resolveVisitorParty,
  type VisitorOwningAction,
  visitorHandle,
  visitorItemById,
} from "@clockgrove/kernel";
import { refused, type VisitorAct } from "../act.js";
import { actsOfClaim } from "../deeds.js";
import { VISITOR_COMMONS } from "../events.js";
import { recordFact, replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { findOperands } from "../finding.js";
import { offer } from "../offers.js";
import { decodeAction, holdsOnly, isRecord, joined, textsIn } from "../reading.js";

declare module "../family.js" {
  interface VisitorFamilies {
    owning: { readonly owning: VisitorOwningAction };
  }
}

const OWNING_ACTION_FIELDS: Readonly<Record<VisitorOwningAction["kind"], readonly string[]>> = {
  "own-claim": ["objectId"],
  "own-keep": ["objectId"],
  "own-release": ["objectId"],
  "own-allow": ["objectId", "to"],
  "own-disallow": ["objectId", "to"],
};

function decide(act: VisitorAct, action: VisitorOwningAction) {
  const { presentPersonas = [] } = act.locked.holdings ?? {};
  const { ownership } = act.behavior.policy;
  const visitor = { ...act, presentPersonas };
  return decideVisitorOwning(ownership, act.policy, act.current, visitor, action);
}

export const owningFamily: VisitorFamily<"owning"> = {
  id: "owning",
  commands: [VISITOR_COMMONS],
  events: [VISITOR_COMMONS],
  perceived: true,
  decode({ payload }) {
    if (!holdsOnly(payload, "action")) return undefined;
    const owning = decodeAction<VisitorOwningAction>(
      OWNING_ACTION_FIELDS,
      payload.action,
      (_field, value) => typeof value === "string",
    );
    return owning && joined({ owning });
  },
  offers({ act, policy, things, people, personaId, words }) {
    // Alone in the world, nobody asks whose a thing is.
    if (policy.consent === undefined) return [];
    const others = [
      ...people.filter(({ id }) => id !== personaId).map(({ id, name }) => ({ id, name, who: id })),
      ...things
        .filter(({ entity }) => entity.needs || entity.conversationMode)
        .map(({ id, name, objectId }) => ({ id, name, who: objectId as string })),
    ];
    // Only permission travels across rooms. Use the same known handles as the command,
    // without adding remote property to the things every other family can reach.
    const visible = new Set(things.map(({ objectId }) => objectId));
    const remote =
      words && people.length
        ? act.state.entities.flatMap(({ objectId, ownership }) => {
            if (
              visible.has(objectId) ||
              ownership?.owner?.kind !== "persona" ||
              ownership.owner.personaId !== personaId
            )
              return [];
            const item = visitorItemById(act.policy, objectId);
            const known = item && knownVisitorItem(act.policy, act, item);
            return known ? [{ id: known.id, name: known.name, objectId }] : [];
          })
        : [];
    return [...things, ...remote].flatMap(({ id, name, objectId }) => {
      const open = (kind: "own-claim" | "own-keep" | "own-release", says: string) =>
        decide(act, { kind, objectId }).ok
          ? [
              offer({ kind, objectId: id }, says, VISITOR_COMMONS, {
                action: { kind, objectId: id },
              }),
            ]
          : [];
      const say = (kind: "own-allow" | "own-disallow", says: (to: string) => string) =>
        others.flatMap(({ id: to, name: whom, who }) =>
          decide(act, { kind, objectId, to: who }).ok
            ? [
                offer({ kind, objectId: id, to }, says(whom), VISITOR_COMMONS, {
                  action: { kind, objectId: id, to },
                }),
              ]
            : [],
        );
      if (!visible.has(objectId))
        return people
          .filter((person) => person.id !== personaId)
          .map(({ id: to, name: whom }) => {
            const action = { kind: "own-allow", objectId: id, to };
            return {
              ...offer(action, `let ${whom} use ${name}, which is yours`, VISITOR_COMMONS, {
                action,
              }),
              elsewhere: { id, name },
              unseen: true as const,
            };
          });
      return [
        ...open("own-claim", `claim ${name}, which is nobody's, as your own`),
        ...open("own-keep", `tend your claim on ${name}, so it goes on`),
        ...open("own-release", `give up ${name}, so it is nobody's`),
        ...say("own-allow", (to) => `let ${to} do as they like with ${name}, which is yours`),
        ...say("own-disallow", (to) => `no longer let ${to} do as they like with ${name}`),
      ];
    });
  },
  reads: ({ payload }, { policy }) => {
    const { action } = payload;
    const named = new Set(textsIn(payload));
    // A discovered item's public handle can differ from its stored id.
    if (
      isRecord(action) &&
      action.kind === "own-allow" &&
      typeof action.objectId === "string" &&
      !visitorItemById(policy, action.objectId)
    ) {
      const item = policy.entities.find((item) => visitorHandle(policy, item) === action.objectId);
      if (item) named.add(item.id);
    }
    return { named };
  },
  run(act, { owning }) {
    // Whose hands it is in is read under the act's own lock, so it names no revision.
    const found = findOperands(act, decodeOpaqueId(owning.objectId, "ObjectId"));
    if (!found.ok) {
      // A known handle on the owner's own property still works across rooms.
      // Never resolve a stranger's inventory or an undiscovered handle this way.
      if (owning.kind === "own-allow") {
        const item =
          visitorItemById(act.policy, owning.objectId) ??
          act.policy.entities.find((item) => visitorHandle(act.policy, item) === owning.objectId);
        const title = item && ownerOf(act.state, act.behavior.policy.ownership, item.id);
        if (
          item &&
          knownVisitorItem(act.policy, act, item)?.id === owning.objectId &&
          title?.on === item.id &&
          title.owner?.kind === "persona" &&
          title.owner.personaId === act.personaId
        )
          return recordFact(act, decide(act, { ...owning, objectId: item.id }));
      }
      return refused(found);
    }
    const named = { ...owning, objectId: found.first };
    if (named.kind === "own-claim") {
      const decision = decide(act, named);
      if (!decision.ok) return recordFact(act, decision);
      return recordFact(act, decision, {
        acts: actsOfClaim({ ...act, after: decision.state }, named.objectId),
      });
    }
    if (!("to" in named)) return recordFact(act, decide(act, named));
    const to = resolveVisitorParty(act.policy, act.current, act, named.to);
    return recordFact(act, decide(act, { ...named, to: to ?? named.to }));
  },
  replay: {
    [VISITOR_COMMONS]: (state, payload) =>
      replayFact(state, payload, parseOwningFact, applyOwningFact),
  },
};
