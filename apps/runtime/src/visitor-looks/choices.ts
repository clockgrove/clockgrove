import { type VisitorOffer, visitorChoices } from "@clockgrove/application";
import { holdingView, lookAsVisitor } from "@clockgrove/kernel";
import { livingLook } from "../visitor-look.js";

import { harmActs } from "./care-acts.js";
import type { Look, MapSight, OpenAct, SightedRead } from "./family.js";
import { peopleHere, recognisedLook } from "./people.js";
import { lookFamilies } from "./registered.js";
import { withVisitorSnapshot } from "./way-back.js";

type Candidate = Pick<VisitorOffer, "act" | "type" | "payload"> &
  Partial<Pick<VisitorOffer, "says">>;

/** Attempts the menu leaves out of a dark place: listing one would tell what is fastened there. */
const darkAttempts = ["force", "fasten", "unfasten"];

const orderActs = new Set(["visitor.question", "visitor.detain", "visitor.hear"]);

/** Translate a fully bound family offer to the corresponding guest tool inputs. */
function played({ act, type, payload }: Candidate) {
  if (orderActs.has(type)) {
    const { kind, ...fields } = act;
    return { kind: "order", act: kind, ...fields };
  }
  if (type === "visitor.stand") return { kind: "stand", instruction: payload.instruction };
  if (type === "visitor.move") return { kind: "go", exit: act.exit };
  if (type === "visitor.mobility" && ["pickup", "drop", "give"].includes(act.kind))
    return { kind: "carry", act: act.kind, thingId: act.objectId, ...(act.to && { toId: act.to }) };
  if (
    type === "visitor.mobility" &&
    act.kind.endsWith("-gift") &&
    payload.action &&
    typeof payload.action === "object" &&
    "giftId" in payload.action
  )
    return {
      kind: "carry",
      act: act.kind.slice(0, -"-gift".length),
      thingId: payload.action.giftId,
    };
  if (type === "visitor.use" && payload.use)
    return {
      kind: "use",
      ...(act.toolId && { toolId: act.toolId }),
      targetId: act.targetId,
      use: payload.use,
    };

  return act;
}

/**
 * Proposals made from the same placements and visible roster as this visitor's look, by whether the
 * rules take them now, and the kinds withheld from the menu. When the world moved on since `read`,
 * none is in either list: what the look opens is then listed unjudged. Undefined when the world
 * takes no act of theirs.
 */
export async function choices(
  read: Pick<
    SightedRead,
    | "reader"
    | "stored"
    | "client"
    | "authorization"
    | "visitor"
    | "context"
    | "scope"
    | "state"
    | "head"
    | "installed"
    | "sight"
    | "resources"
    | "person"
  > &
    Pick<Look, "requests"> & { sight: SightedRead["sight"] & Pick<MapSight, "brought"> },
  acts: readonly OpenAct[],
  restore: readonly string[],
  formsOnly = false,
) {
  const { sight, state, visitor, authorization } = read;
  const view = lookAsVisitor(sight.policy, sight.anchor, state, sight.possessions, sight.observer);
  if (!view.ok || state.games?.over) return undefined;
  const refusedSenses: Candidate["act"][] = [];
  const holdChoices: { act: VisitorOffer["act"]; says: string }[] = [];
  const look: Look = await recognisedLook(
    { ...read, view, watching: false, clockPolicy: undefined },
    read,
  );
  const { shown, ways, lighting, inView } = livingLook(look);
  const people = (await peopleHere(look)).map(read.person);
  const withheld = lighting.light === "dark" ? darkAttempts : [];
  // Families import the choice builder too. Read the registry only once it is initialized.
  const sceneForms = lookFamilies.flatMap((family) => family.sceneForms ?? []);
  const kinds = new Set(acts.map((a) => a.kind));
  const offered = ({ act, unseen }: VisitorOffer) => {
    if (!unseen && sceneForms.includes(act.kind)) kinds.add(act.kind);
  };
  const extra: Candidate[] = [];
  const add = (act: Candidate["act"], type: string, fields: object) =>
    extra.push({ act, type, payload: { schemaVersion: 1, ...fields } });
  const commons = (action: Candidate["act"], kind = action.kind) =>
    add({ ...action, kind }, "visitor.commons", { action });
  const hand = holdingView(
    sight.policy.holdings,
    state.privateHoldings,
    { ...visitor, principalId: authorization.principalId },
    [],
  );
  for (const { id: pieceId } of hand?.pieces ?? []) {
    commons({ kind: "play", pieceId }, "play-piece");
    for (const { id: personId } of people)
      for (const kind of ["show", "pass"]) commons({ kind, pieceId, personId });
  }
  for (const table of hand?.tables ?? [])
    for (const pile of table.piles)
      commons({
        kind: "draw-card",
        gameId: table.gameId,
        holdingId: table.holdingId,
        pileId: pile.id,
      });
  // One that still needs the player's choice, or is no commons act, never decodes, so it is not judged.
  for (const act of acts) commons(act);
  for (const targetId of restore) {
    const action = { kind: "restore", targetId };
    add(action, "visitor.use", { action });
  }
  if (kinds.has("sleep")) {
    // With nothing to rouse the player, offer the shortest duration the wait command takes.
    const wait = sight.policy.rousing?.length ? {} : { minutes: 1 };
    add({ kind: "sleep", ...wait }, "visitor.wait", wait);
    if (sight.policy.playerNeeds || sight.policy.tiredness)
      add({ kind: "rest", ...wait }, "visitor.wait", { ...wait, rest: true });
  }
  for (const action of harmActs(sight.policy)) add(action, "visitor.care", { action });
  if (sight.policy.playerNeeds)
    add({ kind: "fatal" }, "visitor.care", { action: { kind: "fatal", agree: ["harm", "fatal"] } });
  if (sight.policy.carrying)
    for (const [id, container] of shown) {
      const placed = inView.get(id);
      if (!placed?.entity.containment?.capacity) continue;
      for (const [other, item] of shown) {
        const loose = inView.get(other);
        if (other === id || !loose?.loose || loose.held) continue;
        const pair = { objectId: item.id, containerId: container.id };
        add({ kind: "put", ...pair }, "visitor.mobility", {
          action: { kind: "placeInContainer", ...pair },
        });
      }
    }
  const visible = new Set<string>([...shown.values()].map((thing) => thing.id));
  const nearby = new Set(people.map((person) => person.id));
  const clashes = new Set(acts.flatMap((a) => (a.kind === "amount-clash" ? [a.id] : [])));
  const available = (candidate: Candidate) => {
    const { act, type } = candidate;
    // A directed invitation supplies its own operands, even without a visible person or load.
    if (
      type === "visitor.commons" &&
      act.help === "lift" &&
      (act.kind === "accept" || act.kind === "decline")
    )
      return true;
    if (
      typeof act.personId === "string" &&
      !nearby.has(act.personId) &&
      !(act.kind === "ask-hold" && visible.has(act.personId))
    )
      return false;
    if (typeof act.objectId === "string" && !visible.has(act.objectId)) return false;
    // Keep the words of visible requests even when the answer will be a refusal.
    if (
      type === "visitor.commons" &&
      candidate.says &&
      ["ask-hold", "accept-hold", "decline-hold", "end-hold"].includes(act.kind)
    ) {
      holdChoices.push({ act, says: candidate.says });
      return true;
    }
    if (act.kind === "amount-clash") return typeof act.id === "string" && clashes.has(act.id);
    if (type === "visitor.wait") return extra.includes(candidate);
    if (act.kind === "touch" || act.kind === "listen") return kinds.has(act.kind);
    if (withheld.includes(act.kind)) return false;
    if (type === "visitor.commons")
      return (
        act.kind === "tell-vote" ||
        extra.includes(candidate) ||
        act.kind.startsWith("game-") ||
        kinds.has(act.kind)
      );
    if (orderActs.has(type)) return true;
    return [
      "visitor.move",
      "visitor.stand",
      "visitor.use",
      "visitor.mobility",
      "visitor.examine",
      "visitor.sense",
      "visitor.care",
      "visitor.shove",
      "visitor.ask",
      "visitor.play",
      "visitor.tear",
      "visitor.brace",
      "visitor.bar",
      "visitor.fasten",
      "visitor.unfasten",
      "visitor.force",
    ].includes(type);
  };
  const judged = formsOnly
    ? undefined
    : await withVisitorSnapshot(
        read,
        ways[0]?.name ?? "here",
        (request, locked, installed, behavior) =>
          visitorChoices(
            [request, { ...locked, canRestore: restore.length > 0 }, installed, behavior],
            {
              people,
              shown,
              extra,
              available,
              offered,
              refusedSense: (act) => refusedSenses.push(act),
            },
          ),
        "own",
      );
  if (!judged) {
    // A step out or a newer head precludes bound choices. Collect only the kinds
    // offered by the original look, without judging commands against a different head.
    await withVisitorSnapshot(
      {
        ...read,
        stored: {
          ...read.stored,
          document: { ...read.stored.document, state },
          visitorAnchor: sight.anchor,
          visitorSenses: sight.observer.senses,
          holdings: { possessions: sight.possessions, presentPersonas: [] },
          brought: sight.brought,
        },
      },
      ways[0]?.name ?? "here",
      (...args) =>
        visitorChoices(args, { people, shown, offered, extra: [], available: () => false }),
      "forms",
    );
  }
  const { ready = [], refused = [] } = judged ?? {};
  // The first allowed tool supplies the phrase. Every alternative remains in may.act.
  const unbound = new Set<string>(sight.policy.uses?.map(({ name }) => name));
  const useChoices = ready.flatMap(({ act, says }) =>
    act.kind === "use" && says && typeof act.use === "string" && unbound.delete(act.use)
      ? [{ act, says }]
      : [],
  );
  return {
    forms: sceneForms.filter((kind) => kinds.has(kind)).map((kind) => ({ kind })),
    useChoices,
    ready: ready.map(played),
    needs:
      judged?.needs.map(({ candidate, reason }) => ({ action: played(candidate), reason })) ?? [],
    refused: refused.map(played),
    refusedSenses,
    withheld,
    holdChoices,
  };
}
