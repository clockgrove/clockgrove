import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  type BodyAction,
  decideBodyAction,
  localPlayer,
  observePlayer,
  playerCondition,
  visitorsOf,
} from "@clockgrove/kernel";
import { PartitionStateIntegrityError } from "../../partition-state.js";
import { refused } from "../act.js";
import { visitorOf } from "../bodies.js";
import { confirmationOf, confirming } from "../confirming.js";
import type { VisitorFamily } from "../family.js";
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
      "step-out": [],
      return: [],
      follow: ["personaId"],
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

export const careFamily: VisitorFamily<"care"> = {
  id: "care",
  commands: [CARE],
  events: [CARE],
  offers: () => [],
  decode({ payload, installed }) {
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
    const fields = { care, ...confirmation };
    if (care.kind !== "return") return joined(fields);
    // A suspended body has no anchor. The recorded return room replaces this routing default.
    return (anchor) => ({
      ok: true,
      transition: null,
      spaceId: anchor ?? decodeOpaqueId(installed.policy.entrySpaceId, "SpaceId"),
      ...fields,
    });
  },
  run(act, { care, confirmCommandId }) {
    const { state, policy, eventId } = act;
    const result = decideBodyAction(state, policy, act, care, eventId);
    let warning: string | undefined;
    if (!result.ok) {
      if (result.code !== "confirm-fatal") return unavailable(result.code);
      const confirm = confirming(
        act,
        { care, warning: result.warning, head: act.locked.coveredHeadSequence.toString() },
        confirmCommandId !== undefined,
      );
      if (!confirmCommandId) return confirm.ask("This will end your body's life permanently.");
      if (!confirm.matches()) return confirm.mismatch();
      warning = result.warning;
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
    const away = care.kind === "step-out" || care.kind === "follow";
    const payload = {
      action: care,
      ...(away && { mode: policy.steppedOutBody ?? "live" }),
      ...(warning && { warning, confirmCommandId }),
    };
    return act.append(
      CARE,
      payload,
      result.ok && (away || care.kind === "return")
        ? { visitorSpaceId: visitorsOf(result.state).body(act)?.spaceId ?? undefined }
        : {},
    );
  },
  facts: {
    [CARE]: (state, event) => {
      const payload = event.payload;
      if (!isRecord(payload)) throw new PartitionStateIntegrityError("malformed-document");
      const { mode, warning } = payload;
      const action = read(payload.action);
      if (
        !action ||
        (mode !== undefined && mode !== "live" && mode !== "out" && mode !== "follow") ||
        (action.kind === "fatal" &&
          (typeof warning !== "string" || typeof payload.confirmCommandId !== "string"))
      )
        throw new PartitionStateIntegrityError("malformed-document");
      if (action.kind === "condition" || action.kind === "observe") return state;
      // Replay uses the choices accepted at this event, independent of later pack edits.
      const next = decideBodyAction(
        state,
        {
          playerNeeds: "objectId" in action ? { clothing: [action.objectId] } : {},
          ...(mode && { steppedOutBody: mode }),
          ...("agree" in action && { game: { harm: true } }),
        },
        visitorOf(event.attribution),
        action,
        decodeOpaqueId(event.eventId, "EventId"),
        typeof warning === "string" ? warning : undefined,
      );
      if (!next.ok) throw new PartitionStateIntegrityError("malformed-document");
      return next.state;
    },
  },
};
