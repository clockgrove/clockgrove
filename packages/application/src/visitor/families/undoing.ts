import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  applyKeptPoints,
  createWorldState,
  type GamePerson,
  gameFactOf,
  keptThroughUndo,
  samePerson,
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

/** A private world's closures apply to everyone. Replace an earlier closing of the same subject
 * for the same character, leaving the restored stance and other subjects alone. */
function applyKept(state: WorldState, { kept, closures }: UndoneFact): WorldState {
  const next = applyKeptPoints(state, kept);
  if (!closures?.length) return next;
  const { ended = [], closed = [] } = state.stances ?? {};
  const key = ({ actorId, subjectId }: (typeof closures)[number]) =>
    JSON.stringify([actorId, subjectId]);
  const replaced = new Set(closures.map(key));
  return {
    ...next,
    stances: { ended, closed: [...closed.filter((one) => !replaced.has(key(one))), ...closures] },
  };
}

function subjectName(act: VisitorAct, id: string) {
  return act.behavior.policy.stances?.subjects.find((subject) => subject.id === id)?.asked[0];
}

const told = (act: VisitorAct, { kept, closures, engine: { modelCalls, sent } }: UndoneFact) => [
  ...kept.map(({ game, points, worth, credit }) => {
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
    const { acts, players, engine, returned } = back;
    const elsewhere = back.places.map((place) => {
      const facts = place.facts ?? [];
      return { facts, kept: keptThroughUndo(act.policy.games, place.restoredGames, facts) };
    });
    // A walk can change both membership and persona. Only the verified return
    // identity can additionally claim points in another place.
    const mine = (point: GamePerson) => samePerson(point, act);
    const mineElsewhere = (point: GamePerson) =>
      mine(point) || (returned?.visitor !== undefined && samePerson(point, returned.visitor));
    const otherKept = elsewhere.flatMap((place) => place.kept.filter(mineElsewhere));
    const reversed = (facts: readonly unknown[], stays: typeof kept, owns: typeof mine) =>
      facts.flatMap((value) => {
        const point = gameFactOf(value);
        if (
          point?.action !== "game-points" ||
          !owns(point) ||
          (!point.ending &&
            stays.some(
              (one) =>
                one.gameId === point.gameId &&
                !!one.hint === !!point.hint &&
                one.points === point.points &&
                samePerson(one, point),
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
      ...reversed(back.facts, kept, mine),
      ...elsewhere.flatMap((place) => reversed(place.facts, place.kept, mineElsewhere)),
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
      acts,
      players,
      kept,
      engine,
      ...(closures?.length && { closures }),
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
            kept: told(act, { ...fact, kept: [...kept.filter(mine), ...otherKept] }),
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
        ...(fact ? applyKeptPoints(state, fact.kept) : state),
        revision: BigInt(payload.revision),
      });
    },
    [VISITOR_COMMONS]: (state, payload) => replayFact(state, payload, undoneFactOf, applyKept),
  },
};
