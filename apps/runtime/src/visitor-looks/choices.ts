import { type VisitorOffer, visitorChoices } from "@clockgrove/application";
import { holdingView, lookAsVisitor } from "@clockgrove/kernel";
import { livingLook } from "../visitor-look.js";
import type { Look, OpenAct, SightedRead } from "./family.js";
import { peopleHere } from "./people.js";
import { withVisitorSnapshot } from "./way-back.js";

type Candidate = Pick<VisitorOffer, "act" | "type" | "payload">;

/** Translate a fully bound family offer to the corresponding guest tool inputs. */
function played({ act, type, payload }: Candidate) {
  if (type === "visitor.move") return { kind: "go", exit: act.exit };
  if (type === "visitor.mobility" && ["pickup", "drop", "give"].includes(act.kind))
    return { kind: "carry", act: act.kind, thingId: act.objectId, ...(act.to && { toId: act.to }) };
  if (type === "visitor.use" && payload.use)
    return { kind: "use", toolId: act.toolId, targetId: act.targetId, use: payload.use };

  return act;
}

/** Proposals made from the same placements and visible roster as this visitor's look. */
export async function choices(
  read: Pick<
    SightedRead,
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
  >,
  acts: readonly OpenAct[],
  restore: readonly string[],
) {
  const { sight, state, visitor, authorization } = read;
  const view = lookAsVisitor(sight.policy, sight.anchor, state, sight.possessions, sight.observer);
  if (!view.ok || state.games?.over) return [];
  const look: Look = { ...read, view, watching: false, clockPolicy: undefined };
  const { shown, ways, lighting } = livingLook(look);
  const people = (await peopleHere(look)).map(read.person);
  const kinds = new Set(acts.map((a) => a.kind));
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
  for (const targetId of restore) {
    const action = { kind: "restore", targetId };
    add(action, "visitor.use", { action });
  }
  if (kinds.has("sleep")) {
    // With nothing to rouse the player, offer the shortest duration the wait command takes.
    const wait = sight.policy.rousing?.length ? {} : { minutes: 1 };
    add({ kind: "sleep", ...wait }, "visitor.wait", wait);
    if (sight.policy.playerNeeds || sight.policy.tiredness?.warm)
      add({ kind: "rest", ...wait }, "visitor.wait", wait);
  }
  if (sight.policy.playerNeeds)
    add({ kind: "fatal" }, "visitor.care", { action: { kind: "fatal", agree: ["harm", "fatal"] } });
  if (sight.policy.carrying)
    for (const [id, container] of shown) {
      const placed = livingLook(look).inView.get(id);
      if (!placed?.entity.containment?.capacity) continue;
      for (const [other, item] of shown) {
        const loose = livingLook(look).inView.get(other);
        if (other === id || !loose?.loose || loose.held) continue;
        const pair = { objectId: item.id, containerId: container.id };
        add({ kind: "put", ...pair }, "visitor.mobility", {
          action: { kind: "placeInContainer", ...pair },
        });
      }
    }
  const available = (candidate: Candidate) => {
    const { act, type } = candidate;
    if (type === "visitor.wait") return extra.includes(candidate);
    if (act.kind === "touch" || act.kind === "listen") return kinds.has(act.kind);
    if (["force", "fasten", "unfasten"].includes(act.kind) && lighting.light === "dark")
      return false;
    if (type === "visitor.commons")
      return (
        extra.includes(candidate) ||
        act.kind.startsWith("game-") ||
        kinds.has(act.kind) ||
        act.kind === "amount-clash"
      );
    return [
      "visitor.move",
      "visitor.use",
      "visitor.mobility",
      "visitor.examine",
      "visitor.sense",
      "visitor.care",
      "visitor.shove",
      "visitor.play",
      "visitor.tear",
      "visitor.brace",
      "visitor.bar",
      "visitor.fasten",
      "visitor.unfasten",
      "visitor.force",
    ].includes(type);
  };
  const judged = await withVisitorSnapshot(
    read,
    ways[0]?.name ?? "here",
    (request, locked, installed, behavior) =>
      visitorChoices(
        [request, { ...locked, canRestore: restore.length > 0 }, installed, behavior],
        { people, shown, extra, available },
      ),
  );
  return (judged ?? []).map(played);
}
