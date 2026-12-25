import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  applyKeptPoints,
  createWorldState,
  type KeptPoints,
  keptThroughUndo,
  type UndoneFact,
  undoneFactOf,
} from "@clockgrove/domain";
import { encodeCanonicalNode } from "../../canonical-node.js";
import { CLOCK_POLICY_CHANGED } from "../../event-registry.js";
import { computePayloadHash } from "../../journal-verification.js";
import type { TimelineClockPolicy } from "../../timeline-clock.js";
import type { WorldCommandAppend } from "../../world-command/types.js";
import { refused, type VisitorAct } from "../act.js";
import { VISITOR_COMMONS } from "../events.js";
import { replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { decodeAction, holdsOnly, isRecord, joined } from "../reading.js";

/** A player's word on taking back: their own last act, or another's question about theirs. */
export type UndoAction =
  | { readonly kind: "undo" }
  | { readonly kind: "undo-agree" | "undo-decline"; readonly undoId: string };

declare module "../family.js" {
  interface VisitorFamilies {
    undoing: { readonly undo: UndoAction };
  }
}

/**
 * What the journal answered an undo under the place's lock: why not, or that the locked state is now
 * the world as it was just before the act.
 */
export type TakenBack =
  | {
      readonly refused: string;
      /** The personas of the players who have yet to agree, and what they agree to. */
      readonly waiting?: readonly string[];
      readonly undoId?: string;
    }
  | {
      /** The revision the partition had: it only grows. */
      readonly revision: bigint;
      /** The clock's policy before the undo, and the wall time of it. */
      readonly clock: TimelineClockPolicy;
      readonly wallTime: bigint;
      readonly acts: number;
      readonly players: readonly string[];
      /** What the acts taken back did to the world's games, as recorded. */
      readonly facts: readonly unknown[];
    };

const UNDO_FIELDS: Readonly<Record<UndoAction["kind"], readonly string[]>> = {
  undo: [],
  "undo-agree": ["undoId"],
  "undo-decline": ["undoId"],
};

const REASONS: Readonly<Record<string, string>> = {
  "not-private": "Only an act in a private world can be taken back.",
  "world-goes-on":
    "Time here runs on its own and anyone may come in, so an act can't be taken back for everyone.",
  "nothing-to-undo": "There is no act of yours to take back.",
  "no-such-undo": "Nobody is asking to take back an act, or they are asking about another one now.",
  "undo-declined": "You said no, so nothing is taken back.",
  "agreement-needed":
    "Others have acted since, so this is taken back once each of them has agreed. Silence is not agreement.",
  previewed: "A preview was made of this world since that act, so it can't be taken back.",
};

/** The undo a visitor's command asks for, if it is one. */
export function undoActionOf(type: string, payload: unknown): UndoAction | undefined {
  if (type !== VISITOR_COMMONS || !isRecord(payload) || !holdsOnly(payload, "action"))
    return undefined;
  return decodeAction<UndoAction>(
    UNDO_FIELDS,
    payload.action,
    (_field, value) => typeof value === "string",
  );
}

/** What was kept, in words for the player. */
const told = (act: VisitorAct, kept: readonly KeptPoints[]) =>
  kept.map(({ gameId, points, worth }) => {
    const game = act.state.games?.open.find((one) => one.gameId === gameId)?.game;
    const name = act.policy.games?.find(({ id }) => id === game)?.score?.name ?? "score";
    return `${points}: ${worth} on ${name}`;
  });

export const undoingFamily: VisitorFamily<"undoing"> = {
  id: "undoing",
  commands: [VISITOR_COMMONS],
  events: [VISITOR_COMMONS],
  decode({ type, payload }) {
    const undo = undoActionOf(type, payload);
    return undo && joined({ undo });
  },
  // A player's free words never take an act back: undo is asked for by name.
  offers: () => [],
  reads: () => undefined,
  run(act): WorldCommandAppend {
    const { state, locked } = act;
    const back = locked.takenBack;
    if (back === undefined) throw new TypeError("an undo reads what the journal took back");
    if ("refused" in back) {
      const { refused: code, waiting, undoId } = back;
      const append = refused({ code, reason: REASONS[code] ?? "It can't be taken back." });
      const { refusal, ...result } = append.stableResult as { readonly refusal: object };
      return {
        ...append,
        visitorDenial: "policy-denied",
        stableResult: {
          ...result,
          refusal: { ...refusal, ...(waiting && { waiting }), ...(undoId && { undoId }) },
        },
      };
    }
    const kept = keptThroughUndo(act.policy.games, state.games, back.facts);
    const fact: UndoneFact = { action: "undone", acts: back.acts, players: back.players, kept };
    const next = createWorldState({
      ...applyKeptPoints(state, kept),
      revision: back.revision + 1n,
    });
    const clockPolicy: TimelineClockPolicy = {
      ...locked.clockPolicy!,
      version: back.clock.version + 1n,
      simulationAnchor: state.simulationTime,
      wallAnchor: back.wallTime,
    };
    const append = act.append(
      VISITOR_COMMONS,
      {
        revision: next.revision.toString(),
        simulationTime: next.simulationTime.toString(),
        fact,
      },
      {
        changed: next,
        clockPolicy,
        receipt: { undone: { acts: back.acts, players: back.players, kept: told(act, kept) } },
      },
    );
    // Time goes on from the moment the world went back to.
    const [undone] = append.events;
    const payload = {
      reason: "Undo",
      previousVersion: back.clock.version.toString(),
      clockPolicy: encodeCanonicalNode(clockPolicy),
    };
    return {
      ...append,
      events: [
        ...append.events,
        {
          ...undone!,
          eventId: decodeOpaqueId(`${act.commandId}:event:${append.events.length}`, "EventId"),
          type: CLOCK_POLICY_CHANGED,
          payload,
          payloadHash: computePayloadHash(payload),
        },
      ],
    };
  },
  replay: {
    [VISITOR_COMMONS]: (state, payload) =>
      replayFact(state, payload, undoneFactOf, (at, { kept }) => applyKeptPoints(at, kept)),
  },
};
