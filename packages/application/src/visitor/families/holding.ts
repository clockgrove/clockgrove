import type { SpaceId } from "@clockgrove/contracts";
import {
  decideHolding,
  decideTable,
  type HoldingAction,
  holdingPiece,
  perceiveVisitorSpeech,
  type TableAction,
  witnessedSpeech,
} from "@clockgrove/kernel";
import { computePayloadHash } from "../../journal-verification.js";
import { checkActRules } from "../../world-command/game-turns.js";
import { holdingFacts, visitorOf } from "../bodies.js";
import { VISITOR_COMMONS, VISITOR_HOLDING } from "../events.js";
import { commonsReceipt, recordFact, replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { display } from "../handling.js";
import { decodeAction, holdsOnly, isRecord, joined } from "../reading.js";
import { atRecordedTime } from "../recorded.js";

declare module "../family.js" {
  interface VisitorFamilies {
    holding: { readonly commons: HoldingAction | TableAction };
  }
}

const HOLDING_ACTION_FIELDS: Readonly<
  Record<(HoldingAction | TableAction)["kind"], readonly string[]>
> = {
  lay: ["gameId", "holdingId", "pileId", "pieceIds"],
  "draw-card": ["gameId", "holdingId", "pileId"],
  show: ["pieceId", "personId"],
  pass: ["pieceId", "personId"],
  play: ["pieceId"],
};

/**
 * What everyone may know of the act. Only a public play names pieces; who held it, and what was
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
    const commons = decodeAction<HoldingAction | TableAction>(
      HOLDING_ACTION_FIELDS,
      payload.action,
      (field, value) =>
        field === "pieceIds"
          ? Array.isArray(value) && value.every((id) => typeof id === "string")
          : typeof value === "string",
    );
    return commons && joined({ commons });
  },
  // An offer goes to the model that reads a player's own words, and a hand is for its holder alone:
  // only the named act shows, passes or plays a piece.
  offers: () => [],
  reads({ payload }) {
    const recipient = isRecord(payload.action) ? payload.action.personId : undefined;
    return typeof recipient === "string" ? { personas: [recipient] } : {};
  },
  run(act, { commons }) {
    const { policy, state, spaceId, locked } = act;
    if (commons.kind === "lay" || commons.kind === "draw-card") {
      const decision = decideTable(
        state.privateHoldings,
        policy.holdings,
        state.games,
        policy.games,
        visitorOf(act),
        spaceId,
        commons,
      );
      if (!decision.ok) return recordFact(act, decision);
      const { game, open, player, fact } = decision;
      const rule = checkActRules(
        act,
        game,
        open,
        player,
        commons.kind,
        fact.pile,
        fact.action === "laid" ? fact.pieces : undefined,
      );
      if (rule) return recordFact(act, { ok: false, ...rule });
      const visible = fact.action === "laid" && fact.face === "up";
      const says =
        fact.action === "drew"
          ? "A visitor drew a piece."
          : visible
            ? `A visitor laid ${fact.pieces.map((id) => holdingPiece(policy.holdings, fact, id).name).join(", ")} face up.`
            : "A visitor laid pieces face down.";
      const append = recordFact(
        act,
        { ok: true, state, fact: { action: "play", says, spaceId } },
        { holding: fact },
      );
      return visible && act.perception ? { ...append, perceptions: act.perception } : append;
    }
    const decision = decideHolding(
      state.privateHoldings,
      { ...visitorOf(act), spaceId, visitors: locked.visitorListeners ?? [] },
      commons,
      policy.holdings,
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
    const append = recordFact(
      act,
      { ok: true, state, fact: told },
      {
        holding: fact,
        ...(fact.action !== "played" && {
          acts: display(act, {
            act: fact.action === "shown" ? "showed" : "passed",
            to: visitorOf(fact.to),
          }),
        }),
      },
    );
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
  /** A play is perceived as words said aloud there are; recoverActs handles the gesture of a show or pass. */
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
    if (event.type === VISITOR_COMMONS) return commonsReceipt(event);
    if (event.type !== VISITOR_HOLDING) return event;
    const payload = { action: (event.payload as { readonly action?: unknown }).action };
    return { ...event, payload, payloadHash: computePayloadHash(payload) };
  },
};
