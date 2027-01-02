import { ContractDecodeError, decodeAttributionEnvelope } from "@clockgrove/contracts";
import { emptyVisitorSenses, isPlaced, visitorsOf } from "@clockgrove/kernel";
import { AuthorizationRefusedError } from "../authentication.js";
import { type Named, type VisitorOffer, visitorScene } from "../visitor/offers.js";
import { admitVisitorAct } from "../visitor-command.js";
import { VisitorBusyError } from "./play-time.js";
import { runVisit, type Visit, type visitorMoveJudge } from "./visit.js";

type Candidate = Pick<VisitorOffer, "act" | "type" | "payload"> &
  Partial<Pick<VisitorOffer, "says">>;

/** Bind the finite choices of a perceived scene. Words, quantities and reports stay with the player. */
function* bound(offer: VisitorOffer): Generator<Candidate> {
  const { act, type, payload, asks } = offer;
  if (offer.unseen || offer.whole || offer.resident) return;
  if (!asks) {
    yield offer;
    return;
  }
  const choices = Object.values(asks);
  if (choices.length !== 1 || choices[0]?.kind !== "one") return;
  const ask = choices[0];
  if (!ask.needed) yield offer;
  for (const { gives, resident } of ask.of) {
    if (
      resident ||
      !Object.values(gives).every((v) => typeof v === "string" || typeof v === "number")
    )
      continue;
    const fields = gives as Record<string, string | number>;
    yield {
      act: { ...act, ...fields },
      type,
      payload:
        typeof payload.action === "object" && payload.action
          ? { ...payload, action: { ...payload.action, ...fields } }
          : { ...payload, ...fields },
    };
  }
}

/**
 * Judge each proposal independently against the same head: `ready` would be accepted or ask to
 * confirm, `refused` would not. One that names too little to judge is in neither. No live partition
 * or provider is shared.
 */
export function visitorChoices(
  [request, locked, installed, behavior]: Parameters<typeof visitorMoveJudge>,
  view: {
    readonly people: readonly Named[];
    /** Omit to judge only the supplied candidates from an existing menu. */
    readonly shown?: ReadonlyMap<string, { id: string }>;
    readonly extra: readonly Candidate[];
    /** Scene offers before binding finite choices, including those asking for a quantity. */
    readonly offered?: (offer: VisitorOffer) => void;
    readonly refusedSense?: (act: Candidate["act"]) => void;
    readonly available: (candidate: Candidate) => boolean;
  },
) {
  const { live: _live, ...rest } = locked;
  const snapshot = { ...rest, trial: true as const };
  const state = snapshot.document.state;
  const attribution = decodeAttributionEnvelope({
    ...request.command.attribution,
    authorityDecisionId: request.authorityDecision.authorityDecisionId,
  });
  const shared = snapshot.sharedWorld === true || visitorsOf(state).shared();
  // The preview locks a move, so no recipient is named. Only preview helpers on the authorised roster.
  const nearby = new Set(view.people.map((p) => p.id));
  const present = state.visitors?.filter(isPlaced).filter((b) => nearby.has(b.personaId)) ?? [];
  const presentPersonas = present.map((b) => b.personaId);
  const candidates: Candidate[] = [...view.extra];
  const judge = (
    type: string,
    payload: object,
    inspect?: Visit["inspect"],
    warningActHash?: string,
  ) => {
    const asked = {
      ...request,
      command: {
        ...request.command,
        type,
        payload,
        expected: { partitionRevision: state.revision },
      },
    };
    const admitted = admitVisitorAct(asked, installed);
    try {
      return runVisit(
        { admitted, installed, referee: undefined, ...(inspect && { inspect }) },
        asked,
        type === "visitor.stand"
          ? { ...snapshot, visitorListeners: present }
          : snapshot.holdings &&
              (payload as { action?: { kind?: string } }).action?.kind === "ask-hold"
            ? { ...snapshot, holdings: { ...snapshot.holdings, presentPersonas } }
            : warningActHash
              ? { ...snapshot, warningActHash }
              : snapshot,
        attribution,
        behavior,
        state,
        snapshot.visitorSenses ?? emptyVisitorSenses,
        undefined,
        shared,
      );
    } catch (error) {
      if (error instanceof VisitorBusyError) return undefined;
      throw error;
    }
  };
  const { shown } = view;
  if (shown)
    judge("visitor.examine", { schemaVersion: 1, target: "here" }, (act) => {
      const scene = visitorScene(act, "", { people: view.people, residents: [], passed: [] });
      if (scene) {
        const things = scene.things.filter((t) => shown.get(t.objectId)?.id === t.id);
        for (const offer of act.offers({ ...scene, things })) {
          view.offered?.(offer);
          for (const candidate of bound(offer)) candidates.push(candidate);
        }
      }
    });
  const needs: { candidate: Candidate; reason: string }[] = [];
  const accepted = (candidate: Candidate) => {
    const { type, payload } = candidate;
    try {
      const result = judge(type, payload);
      if (!result) return false;
      const answer = result.stableResult as {
        refusal?: { code?: string; reason?: string; actHash?: string };
        found?: readonly unknown[];
        sounds?: readonly string[];
      };
      // As with stakes, look past a warning on the detached snapshot only.
      let denial = answer.refusal;
      if (
        denial?.code === "confirmation-required" &&
        denial.actHash &&
        state.games?.open.length &&
        installed.policy.games?.some((game) => game.needs?.length)
      ) {
        const confirmed = judge(
          type,
          { ...payload, confirmCommandId: request.command.commandId },
          undefined,
          denial.actHash,
        );
        denial = (confirmed?.stableResult as typeof answer | undefined)?.refusal;
      }
      if (denial?.code === "needs-piece" && denial.reason) {
        needs.push({ candidate, reason: denial.reason });
        return false;
      }
      if (type === "visitor.sense" && !("target" in candidate.act)) {
        if (result.outcome === "committed")
          return !!(answer.found?.length || answer.sounds?.length);
        if (answer.refusal?.code === "state-condition" && answer.refusal.reason)
          view.refusedSense?.(candidate.act);
      }
      if (result.outcome === "committed") return true;
      return answer.refusal?.code === "confirmation-required";
    } catch (error) {
      if (error instanceof ContractDecodeError) return undefined;
      if (error instanceof AuthorizationRefusedError) return false;
      throw error;
    }
  };
  const ready: Candidate[] = [];
  const refused: Candidate[] = [];
  const judged = new Set<string>();
  for (const candidate of candidates) {
    const { act, type, payload } = candidate;
    // The caller may propose what the scene offers too.
    const key = JSON.stringify([type, act, payload]);
    if (judged.has(key) || !view.available(candidate)) continue;
    judged.add(key);
    const answer = accepted(candidate);
    if (answer !== undefined) (answer ? ready : refused).push(candidate);
  }
  return { ready, refused, needs };
}
