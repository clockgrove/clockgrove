import { decodeOpaqueId, type SpaceId } from "@clockgrove/contracts";
import {
  type BodyAction,
  decideBodyAction,
  localPlayer,
  observePlayer,
  playerCondition,
  playerDangerWarnings,
  type VisitorMap,
  visitorsOf,
} from "@clockgrove/kernel";
import { computePayloadHash } from "../../journal-verification.js";
import { PartitionStateIntegrityError } from "../../partition-state.js";
import { refused } from "../act.js";
import { visitorOf } from "../bodies.js";
import { confirmationOf, confirming } from "../confirming.js";
import type { VisitorFamily } from "../family.js";
import { frameOf } from "../mobility.js";
import { decodeAction, holdsOnly, isRecord, isStringArray, joined } from "../reading.js";

const CARE = "visitor.care";
declare module "../family.js" {
  interface VisitorFamilies {
    care: { readonly care: BodyAction; readonly confirmCommandId?: string };
  }
}

function read(value: unknown) {
  return decodeAction<BodyAction>(
    {
      condition: [],
      wear: ["objectId"],
      remove: ["objectId"],
      observe: ["personaId"],
      treat: ["personaId"],
      injure: ["agree"],
      lasting: ["agree"],
      fatal: ["agree"],
    },
    value,
    (field, v) => {
      if (field === "agree")
        return (
          isStringArray(v) &&
          // Harm plus at most one explicit irreversible consequence.
          v.length <= 2 &&
          new Set(v).size === v.length &&
          v.every((term) => term === "harm" || term === "lasting" || term === "fatal")
        );
      decodeOpaqueId(v, field === "objectId" ? "ObjectId" : "WorldPersonaId");
      return true;
    },
  );
}

// Keep the specific answer in the receipt and the journal's standard denial in the decision.
const unavailable = (code: string) => ({
  ...refused({ code, reason: "You cannot do that with this body here." }),
  visitorDenial: "policy-denied",
});

type Setback = NonNullable<NonNullable<VisitorMap["playerNeeds"]>["setback"]>;

function recordedRecovery(payload: Readonly<Record<string, unknown>>, action: BodyAction) {
  if (!("setback" in payload || "wakeFrameId" in payload)) return;
  const { setback } = payload;
  if (
    action.kind !== "fatal" ||
    !isRecord(setback) ||
    typeof setback.wakeSpaceId !== "string" ||
    (setback.drop !== "all" && !isStringArray(setback.drop)) ||
    typeof setback.extinguish !== "boolean" ||
    typeof setback.healthCost !== "number" ||
    !Number.isSafeInteger(setback.healthCost) ||
    setback.healthCost < 0 ||
    setback.healthCost >= 10000
  )
    throw new PartitionStateIntegrityError("malformed-document");
  return {
    setback: {
      wakeSpaceId: setback.wakeSpaceId,
      drop: setback.drop,
      extinguish: setback.extinguish,
      healthCost: setback.healthCost,
    } satisfies Setback,
    wakeFrameId: decodeOpaqueId(payload.wakeFrameId, "SpatialFrameId"),
  };
}

function consequence(setback?: Setback) {
  if (!setback) return "This will end your body's life permanently.";
  const losses =
    setback.drop === "all"
      ? "all your possessions"
      : setback.drop.length
        ? "the possessions specified by the game"
        : "";
  return [
    "You will die and wake in " +
      setback.wakeSpaceId +
      " with " +
      (10000 - setback.healthCost) +
      " health.",
    losses && "You will drop " + losses + ".",
    setback.extinguish && "Your lights will go out.",
  ]
    .filter(Boolean)
    .join(" ");
}

export const careFamily: VisitorFamily<"care"> = {
  id: "care",
  commands: [CARE],
  events: [CARE],
  offers: () => [],
  decode({ payload }) {
    const care = read(payload.action);
    if (
      !care ||
      ("agree" in care && care.agree.some((term) => term !== "harm" && term !== care.kind))
    )
      return;
    const confirmation = confirmationOf(payload);
    if (
      (confirmation && care.kind !== "fatal") ||
      !holdsOnly(payload, "action", ...Object.keys(confirmation ?? {}))
    )
      return;
    return joined({ care, ...confirmation });
  },
  run(act, { care, confirmCommandId }) {
    const { state, policy, eventId } = act;
    const setback = care.kind === "fatal" ? policy.playerNeeds?.setback : undefined;
    const recovery = setback && {
      setback,
      wakeFrameId: frameOf(act.installed, setback.wakeSpaceId as SpaceId),
    };
    const decide = (warning?: string) =>
      decideBodyAction(state, policy, act, care, eventId, warning, recovery?.wakeFrameId);
    const result = decide();
    let warning: string | undefined;
    if (!result.ok) {
      if (result.code !== "confirm-fatal") return unavailable(result.code);
      const confirm = confirming(
        act,
        { care, warning: result.warning, head: act.locked.coveredHeadSequence.toString() },
        confirmCommandId !== undefined,
      );
      if (!confirmCommandId) {
        const body = visitorsOf(state).body(act)!;
        const texts = playerDangerWarnings(undefined, body, policy.playerNeeds?.dangers);
        return confirm.warn([...texts, consequence(setback)].join(" "));
      }
      if (!confirm.matches()) return confirm.mismatch();
      warning = result.warning;
      const confirmed = decide(warning);
      if (!confirmed.ok) return unavailable(confirmed.code);
    }
    if (care.kind === "observe") {
      const target = localPlayer(state, act, care.personaId);
      const signs = target && observePlayer(state, policy, act, target);
      if (!signs) return unavailable("unreachable");
      return act.append(CARE, { action: care }, { receipt: { signs } });
    }
    if (care.kind === "condition") {
      const needs = visitorsOf(state).body(act)!.needs!;
      const { hunger, thirst, health, wetness, worn } = needs;
      return act.append(
        CARE,
        { action: care },
        {
          receipt: {
            condition: {
              hunger,
              thirst,
              health,
              wetness,
              worn,
              ...playerCondition(state, act.behavior.policy, act),
            },
          },
        },
      );
    }
    const payload = { action: care, ...recovery, ...(warning && { warning, confirmCommandId }) };
    return act.append(
      CARE,
      payload,
      // A death ends the offers they were party to.
      care.kind === "fatal" ? { changed: state } : {},
    );
  },
  receipt(event) {
    if (!isRecord(event.payload) || !("setback" in event.payload)) return event;
    const { setback, wakeFrameId, ...payload } = event.payload;
    return { ...event, payload, payloadHash: computePayloadHash(payload) };
  },
  facts: {
    [CARE]: (state, event) => {
      const payload = event.payload;
      if (!isRecord(payload)) throw new PartitionStateIntegrityError("malformed-document");
      const { warning } = payload;
      const action = read(payload.action);
      if (
        !action ||
        (action.kind === "fatal" &&
          (typeof warning !== "string" || typeof payload.confirmCommandId !== "string"))
      )
        throw new PartitionStateIntegrityError("malformed-document");
      if (action.kind === "condition" || action.kind === "observe") return state;
      const recovery = recordedRecovery(payload, action);
      // Replay uses the choices accepted at this event, independent of later pack edits.
      const decide = (confirmed?: string) =>
        decideBodyAction(
          state,
          {
            playerNeeds:
              "objectId" in action
                ? { clothing: [action.objectId] }
                : recovery
                  ? { setback: recovery.setback }
                  : {},
            ...("agree" in action && { game: { harm: true } }),
          },
          visitorOf(event.attribution),
          action,
          decodeOpaqueId(event.eventId, "EventId"),
          confirmed,
          recovery?.wakeFrameId,
        );
      // The warning was matched when the player confirmed it, before anything that followed the act.
      const asked = decide();
      const next =
        !asked.ok && asked.code === "confirm-fatal" && warning ? decide(asked.warning) : asked;
      if (!next.ok) throw new PartitionStateIntegrityError("malformed-document");
      return next.state;
    },
  },
};
