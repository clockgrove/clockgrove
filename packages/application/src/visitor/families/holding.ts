import type { SpaceId } from "@clockgrove/contracts";
import {
  decideHolding,
  type HoldingAction,
  holdingPiece,
  perceiveVisitorSpeech,
  witnessedSpeech,
} from "@clockgrove/kernel";
import { computePayloadHash } from "../../journal-verification.js";
import { holdingFacts, visitorOf } from "../bodies.js";
import { VISITOR_COMMONS, VISITOR_HOLDING } from "../events.js";
import { recordFact, replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { decodeAction, holdsOnly, isRecord, joined } from "../reading.js";
import { atRecordedTime } from "../recorded.js";

declare module "../family.js" {
  interface VisitorFamilies {
    holding: { readonly commons: HoldingAction };
  }
}

const HOLDING_ACTION_FIELDS: Readonly<Record<HoldingAction["kind"], readonly string[]>> = {
  show: ["pieceId", "personId"],
  pass: ["pieceId", "personId"],
  play: ["pieceId"],
};

/**
 * What everyone may know of the act. Only a play says which piece it was; who held it, and what was
 * shown or passed, is in the private `visitor.holding` event beside it.
 */
type PublicAct =
  | { readonly action: "show" | "pass"; readonly to: string; readonly spaceId: string }
  | { readonly action: "play"; readonly says: string; readonly spaceId: string };

function publicActOf(fact: unknown): PublicAct | undefined {
  if (!isRecord(fact)) return undefined;
  const { action } = fact;
  const told = action === "play" ? "says" : action === "show" || action === "pass" ? "to" : null;
  return told !== null &&
    Object.keys(fact).length === 3 &&
    typeof fact[told] === "string" &&
    typeof fact.spaceId === "string"
    ? (fact as PublicAct)
    : undefined;
}

export const holdingFamily: VisitorFamily<"holding"> = {
  id: "holding",
  commands: [VISITOR_COMMONS],
  events: [VISITOR_COMMONS, VISITOR_HOLDING],
  perceived: true,
  decode({ payload }) {
    if (!holdsOnly(payload, "action")) return undefined;
    const commons = decodeAction<HoldingAction>(
      HOLDING_ACTION_FIELDS,
      payload.action,
      (_field, value) => typeof value === "string",
    );
    return commons && joined({ commons });
  },
  // An offer goes to the model that reads a player's own words, and a hand is for its holder alone:
  // only the named act shows, passes or plays a piece.
  offers: () => [],
  reads: () => ({}),
  run(act, { commons }) {
    const { policy, state, spaceId, locked } = act;
    const decision = decideHolding(
      state.privateHoldings,
      { ...visitorOf(act), spaceId, visitors: locked.visitorListeners ?? [] },
      commons,
    );
    if (!decision.ok) return recordFact(act, decision);
    const { fact } = decision;
    const told: PublicAct =
      commons.kind === "play"
        ? {
            action: "play",
            says: `A visitor played the ${holdingPiece(policy.holdings, fact, fact.piece).name}.`,
            spaceId,
          }
        : { action: commons.kind, to: commons.personId, spaceId };
    const append = {
      ...recordFact(act, { ok: true, state, fact: told }, { holding: fact }),
      takesNoTime: true as const,
    };
    // Who hears a play is worked out from the journal after the commit, as for a game's ending.
    return commons.kind === "play" && act.perception
      ? { ...append, perceptions: act.perception }
      : append;
  },
  replay: {
    [VISITOR_COMMONS]: (state, payload) => replayFact(state, payload, publicActOf, (at) => at),
  },
  facts: {
    // Rule replay is given the position alone of what became of a hand: no rule may know it.
    [VISITOR_HOLDING]: (state, event) =>
      event.payload === undefined ? state : holdingFacts(state, event.payload),
  },
  /** A play is perceived as words said aloud there are; a show or a pass is the visitors' own. */
  recover(event) {
    const fact =
      event.type === VISITOR_COMMONS && isRecord(event.payload)
        ? publicActOf(event.payload.fact)
        : undefined;
    if (fact?.action !== "play") return undefined;
    const { eventId, commandId, attribution } = event;
    const spaceId = fact.spaceId as SpaceId;
    return atRecordedTime(event, (state, policy, options) => {
      const { witnesses } = witnessedSpeech(
        { kind: "say", text: fact.says },
        spaceId,
        state,
        visitorOf(attribution).personaId,
        policy,
      );
      return perceiveVisitorSpeech(
        state,
        {
          type: VISITOR_COMMONS,
          eventId,
          commandId,
          spaceId,
          observers: witnesses.map((observerId) => ({
            observerId,
            modality: "sound",
            reasonCode: "space-contents",
          })),
        },
        policy,
        options,
      );
    });
  },
  receipt(event) {
    if (event.type !== VISITOR_HOLDING) return event;
    const payload = { action: (event.payload as { readonly action?: unknown }).action };
    return { ...event, payload, payloadHash: computePayloadHash(payload) };
  },
};
