import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  applyKeptClosures,
  applyKeptPoints,
  closuresHere,
  createWorldState,
  discardedOrders,
  forgetDiscardedOrders,
  type GamePerson,
  gameFactOf,
  keptThroughUndo,
  type UndoneFact,
  undoneFactOf,
  type WorldState,
} from "@clockgrove/domain";
import { computePayloadHash } from "../../journal-verification.js";
import {
  CLOCK_POLICY_CHANGED,
  clockChange,
  UNDO,
  undoneClockPolicy,
} from "../../timeline-clock.js";
import type { WorldCommandAppend } from "../../world-command/types.js";
import { refused, type VisitorAct } from "../act.js";
import { stillEnded } from "../ending.js";
import { VISITOR_COMMONS } from "../events.js";
import { replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { offersFrom } from "../offers.js";
import { decodeAction, holdsOnly, isRecord, joined } from "../reading.js";

/** A player's word on taking back: their own last act, or another's question about theirs. */
export type UndoAction =
  | { readonly kind: "undo" | "undo-save" | "undo-return" }
  | { readonly kind: "undo-replace" | "undo-agree" | "undo-decline"; readonly undoId: string };

declare module "../family.js" {
  interface VisitorFamilies {
    undoing: { readonly undo: UndoAction };
  }
}

const UNDO_FIELDS: Readonly<Record<UndoAction["kind"], readonly string[]>> = {
  undo: [],
  "undo-save": [],
  "undo-replace": ["undoId"],
  "undo-return": [],
  "undo-agree": ["undoId"],
  "undo-decline": ["undoId"],
};

const REASONS: Readonly<Record<string, string>> = {
  "not-private": "Only an act in a private world can be taken back.",
  "world-goes-on":
    "Time here runs on its own and anyone may come in, so an act can't be taken back for everyone.",
  "replace-saved-point":
    "Replace your saved point with where you are now? Say yes with undo-replace and this undoId, or leave it as it is.",
  "no-such-replacement": "That question about replacing your saved point is no longer open.",
  "no-saved-point": "You have no saved point here.",
  "nothing-to-undo": "There is no act of yours to take back.",
  "no-such-undo": "Nobody is asking to take back an act, or they are asking about another one now.",
  "undo-declined": "You said no, so nothing is taken back.",
  "agreement-needed":
    "Everyone whose play would change must agree before the act can be taken back. Silence is not agreement.",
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

function applyKept(
  state: WorldState,
  { kept, closures, discarded, ended }: UndoneFact,
): WorldState {
  return stillEnded(
    applyKeptClosures(
      applyKeptPoints(forgetDiscardedOrders(state, discarded), kept),
      closuresHere(state, closures),
    ),
    ended,
  );
}

function subjectName(act: VisitorAct, id: string) {
  return act.behavior.policy.stances?.subjects.find((subject) => subject.id === id)?.asked[0];
}

/** One player has another membership and persona in each place, so an undo knows them as the world does. */
const earnedBy = ({ principalId }: VisitorAct, one: Pick<GamePerson, "principalId">) =>
  one.principalId === principalId;

const told = (act: VisitorAct, { kept, closures, engine: { modelCalls, sent } }: UndoneFact) => [
  ...kept
    .filter((one) => earnedBy(act, one))
    .map(({ game, points, worth, credit }) => {
      const name = act.policy.games?.find(({ id }) => id === game)?.score?.name ?? "score";
      return `${credit?.says ?? points}: ${worth} on ${name}`;
    }),
  ...(closures ?? []).map(
    ({ subjectId }) => `the subject “${subjectName(act, subjectId)}” stays closed`,
  ),
  ...(modelCalls > 0 ? [`what ${modelCalls} model call${modelCalls === 1 ? "" : "s"} cost`] : []),
  ...(sent > 0
    ? [`${sent} thing${sent === 1 ? "" : "s"} already done or sent outside the world`]
    : []),
];

export const undoingFamily: VisitorFamily<"undoing"> = {
  id: "undoing",
  commands: [VISITOR_COMMONS],
  events: [VISITOR_COMMONS],
  decode({ type, payload }) {
    const undo = undoActionOf(type, payload);
    return undo && joined({ undo });
  },
  // A player's free words never take an act back: undo is asked for by name.
  offers: offersFrom(() => []),
  reads: () => undefined,
  run(act): WorldCommandAppend {
    const { state, locked } = act;
    const back = locked.takenBack;
    if (back === undefined) throw new TypeError("an undo reads what the journal took back");
    if ("saved" in back) return act.append(VISITOR_COMMONS, null, { receipt: { saved: true } });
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
    const { acts, players, engine, returned } = back;
    const elsewhere = back.places.map((place) => {
      const facts = place.facts ?? [];
      return { facts, kept: keptThroughUndo(act.policy.games, place.restoredGames, facts) };
    });
    const otherKept = elsewhere.flatMap((place) => place.kept);
    const reversed = (facts: readonly unknown[], stays: typeof kept) =>
      facts.flatMap((value) => {
        const point = gameFactOf(value);
        if (
          point?.action !== "game-points" ||
          !earnedBy(act, point) ||
          (!point.ending &&
            stays.some(
              (one) =>
                one.gameId === point.gameId &&
                !!one.hint === !!point.hint &&
                one.points === point.points &&
                earnedBy(act, one),
            ))
        )
          return [];
        return [
          {
            gameId: point.gameId,
            act: "undo",
            commandId: act.commandId,
            at: state.simulationTime.toString(),
            worth: -point.worth,
            says: point.credit?.says ?? point.points,
          },
        ];
      });
    const scoreChanges = [
      ...reversed(back.facts, kept),
      ...elsewhere.flatMap((place) => reversed(place.facts, place.kept)),
    ];
    const retained = new Set(
      act.behavior.policy.stances?.subjects
        .filter((subject) => subject.undo === "kept")
        .map((subject) => subject.id),
    );
    const restored = new Set(state.stances?.closed.map((one) => one.id));
    const closures = back.closures?.filter(
      (one) => retained.has(one.subjectId) && !restored.has(one.id),
    );
    const fact: UndoneFact = {
      action: "undone",
      ...discardedOrders(state.games, back.facts),
      acts,
      players,
      kept,
      engine,
      ...(closures?.length && { closures }),
      ...(back.ended?.length && { ended: back.ended }),
    };
    const next = createWorldState({
      ...applyKept(state, fact),
      revision: back.revision + 1n,
    });
    const clockPolicy = undoneClockPolicy(
      back.clock,
      locked.clockPolicy!,
      back.reached,
      back.wallTime,
    );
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
        announced: back.places.length > 0,
        ...(returned && { visitorSpaceId: returned.anchor }),
        receipt: {
          ...(scoreChanges.length && { scoreChanges }),
          undone: {
            acts,
            players,
            kept: told(act, { ...fact, kept: [...kept, ...otherKept] }),
            ...(returned && { spaceId: returned.memberRoom }),
          },
        },
      },
    );
    // Time goes on from the moment the world went back to.
    const [undone] = append.events;
    const payload = clockChange(UNDO, back.clock, clockPolicy);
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
    // Another place's record of the undo; any other change of a clock leaves the world as it was.
    [CLOCK_POLICY_CHANGED]: (state, payload) => {
      if (!isRecord(payload) || payload.reason !== UNDO || typeof payload.revision !== "string")
        return state;
      const fact = undoneFactOf(payload.fact);
      return createWorldState({
        ...(fact ? applyKept(state, fact) : state),
        revision: BigInt(payload.revision),
      });
    },
    [VISITOR_COMMONS]: (state, payload) => replayFact(state, payload, undoneFactOf, applyKept),
  },
};
