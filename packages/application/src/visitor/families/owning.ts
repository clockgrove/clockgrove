import { decodeOpaqueId } from "@clockgrove/contracts";
import { applyOwningFact, ownerOf, parseOwningFact } from "@clockgrove/domain";
import {
  decideVisitorOwning,
  knownVisitorItem,
  resolveVisitorParty,
  type VisitorMap,
  type VisitorOwningAction,
  visitorHandle,
  visitorItemById,
} from "@clockgrove/kernel";
import { refused, type VisitorAct } from "../act.js";
import { commonsResults, knownThing, playerName } from "../commons-results.js";
import { actsOfClaim } from "../deeds.js";
import { VISITOR_COMMONS } from "../events.js";
import { recordFact, replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { findOperands } from "../finding.js";
import { already, offer, offersFrom } from "../offers.js";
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

/** The same ownership and discovery gates apply to a distant name in words and by handle. */
function knownProperty(act: VisitorAct, item: VisitorAct["policy"]["entities"][number]) {
  const title = ownerOf(act.state, act.behavior.policy.ownership, item.id);
  if (
    title?.on !== item.id ||
    title.owner?.kind !== "persona" ||
    title.owner.personaId !== act.personaId
  )
    return undefined;
  return knownVisitorItem(act.policy, act, item);
}

function propertyItem(policy: VisitorMap, word: string) {
  return (
    visitorItemById(policy, word) ??
    policy.entities.find((item) => visitorHandle(policy, item) === word)
  );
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
  offers: offersFrom(({ act, things, people, personaId, words }) => {
    const { ownership, shops, trading } = act.behavior.policy;
    const claims = ownership || shops || trading;
    const others = [
      ...people.filter(({ id }) => id !== personaId).map(({ id, name }) => ({ id, name, who: id })),
      ...things
        .filter(({ entity }) => entity.actor || entity.conversationMode)
        .map(({ id, name, objectId }) => ({ id, name, who: objectId as string })),
    ];
    const local = things.flatMap(({ id, name, objectId }) => {
      const open = (kind: "own-claim" | "own-keep" | "own-release", says: string) =>
        decide(act, { kind, objectId }).ok
          ? [
              {
                ...offer({ kind, objectId: id }, says, VISITOR_COMMONS, {
                  action: { kind, objectId: id },
                }),
                ...(kind === "own-claim" && {
                  ...(!claims && { unseen: true as const }),
                  hint: "claim ownership only, the thing stays where it is",
                }),
              },
            ]
          : [];
      const say = (kind: "own-allow" | "own-disallow", says: (to: string) => string) =>
        others.flatMap(({ id: to, name: whom, who }) => {
          const decision = decide(act, { kind, objectId, to: who });
          const action = { kind, objectId: id, to };
          if (decision.ok) return [offer(action, says(whom), VISITOR_COMMONS, { action })];
          return words && (decision.code === "already-allowed" || decision.code === "not-allowed")
            ? [already(action, says(whom), VISITOR_COMMONS, decision.reason)]
            : [];
        });
      const claim =
        claims || words ? open("own-claim", `claim ${name}, which is nobody's, as your own`) : [];
      const release = open("own-release", `give up ${name}, so it is nobody's`);
      return [
        ...claim,
        ...(words && release.length
          ? [
              already(
                { kind: "own-claim", objectId: id },
                `claim ownership of ${name}`,
                VISITOR_COMMONS,
                "It is already yours.",
              ),
            ]
          : []),
        ...(words && claim.length
          ? [
              {
                ...already(
                  { kind: "own-release", objectId: id },
                  `give up ownership of ${name}`,
                  VISITOR_COMMONS,
                  "You do not own that.",
                ),
                ...(!claims && { unseen: true as const }),
              },
            ]
          : []),
        ...open("own-keep", `tend your claim on ${name}, so it goes on`),
        ...release,
        ...say("own-allow", (to) => `let ${to} do as they like with ${name}, which is yours`),
        ...say("own-disallow", (to) => `no longer let ${to} do as they like with ${name}`),
      ];
    });
    // Only permission travels across rooms. Keep remote property out of physical reach.
    if (!words || !people.length) return local;
    const visible = new Set<string>(things.map(({ objectId }) => objectId));
    const remote = act.policy.entities.flatMap((item) => {
      if (visible.has(item.id)) return [];
      const known = knownProperty(act, item);
      if (!known) return [];
      const { id, name } = known;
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
    });
    return [...local, ...remote];
  }),
  reads: ({ payload }, { policy }) => {
    const { action } = payload;
    const named = new Set(textsIn(payload));
    // A discovered item's public handle can differ from its stored id.
    if (isRecord(action) && action.kind === "own-allow" && typeof action.objectId === "string") {
      const item = propertyItem(policy, action.objectId);
      if (item) named.add(item.id);
    }
    return { named };
  },
  run(act, { owning }) {
    // Whose hands it is in is read under the act's own lock, so it names no revision.
    const found = findOperands(act, decodeOpaqueId(owning.objectId, "ObjectId"));
    let objectId: string;
    if (found.ok) objectId = found.first;
    else {
      // Only a known handle on the owner's own property works across rooms.
      if (owning.kind !== "own-allow") return refused(found);
      const item = propertyItem(act.policy, owning.objectId);
      if (!item || knownProperty(act, item)?.id !== owning.objectId) return refused(found);
      objectId = item.id;
    }
    const named = { ...owning, objectId };
    const target =
      "to" in named ? resolveVisitorParty(act.policy, act.current, act, named.to) : undefined;
    const decision = decide(act, "to" in named ? { ...named, to: target ?? named.to } : named);
    if (!decision.ok) return recordFact(act, decision);
    const { fact } = decision;
    const name = knownThing(act, fact.objectId);
    const actText =
      fact.action === "own-allow"
        ? commonsResults[fact.allowed ? "own-allow" : "own-disallow"](
            name,
            fact.to.kind === "persona"
              ? playerName(act, fact.to.personaId)
              : knownThing(act, fact.to.objectId),
          )
        : commonsResults[
            fact.action === "own-keep"
              ? "own-keep"
              : fact.by === "claim"
                ? "own-claim"
                : "own-release"
          ](name);
    return recordFact(act, decision, {
      receipt: { actText },
      ...(fact.action === "own-pass" &&
        fact.by === "claim" && {
          acts: actsOfClaim({ ...act, after: decision.state }, fact.objectId),
        }),
    });
  },
  replay: {
    [VISITOR_COMMONS]: (state, payload) =>
      replayFact(state, payload, parseOwningFact, applyOwningFact),
  },
};
