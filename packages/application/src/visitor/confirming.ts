import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  canonicalBytes,
  sha256Hex,
  type VisitorUseTransition,
  visitorItemById,
} from "@clockgrove/kernel";
import type { WorldCommandAppend } from "../world-command/types.js";
import { refused, type VisitorAct } from "./act.js";
import type { VisitorPayload } from "./family.js";

/** The warned command an act confirms, when its payload names one. */
export function confirmationOf(payload: VisitorPayload) {
  return "confirmCommandId" in payload
    ? { confirmCommandId: decodeOpaqueId(payload.confirmCommandId, "CommandId") }
    : undefined;
}

/**
 * An act that can end or break a thing for good is warned of once, and runs only when the visitor
 * confirms that same act: `named` is what they asked, and the hash binds it to this scene. With
 * `anyScene` the warning holds whatever else moves meanwhile: the act turns on the named thing alone.
 */
export function confirming(
  act: VisitorAct,
  named: object,
  confirmed: boolean,
  { anyScene = false }: { readonly anyScene?: boolean } = {},
) {
  const { command } = act.request;
  const actHash = () =>
    sha256Hex(
      canonicalBytes({
        target: command.target,
        partitionId: act.state.partitionId,
        ...(!anyScene && { revision: act.state.revision }),
        spaceId: act.spaceId,
        policy: act.installed.contentHash,
        principalId: act.principalId,
        personaId: act.personaId,
        membership: act.worldMembershipId,
        type: command.type,
        act: named,
      }),
    );
  function ask(reason: string): WorldCommandAppend {
      return {
        outcome: "rejected",
        visitorDenial: "policy-denied",
        events: [],
        projectionDelta: null,
        stableResult: {
          status: "refused",
          refusal: { code: "confirmation-required", path: "payload", reason, actHash: actHash() },
        },
      };
  }
  return {
    ask,
    /** Whether a confirming act is the one that was warned of. */
    matches: () => !confirmed || act.locked.warningActHash === actHash(),
    mismatch: () =>
      refused({
        code: "invalid-input",
        reason: "This confirmation does not match the warned act.",
      }),
    /** The warning the act earns by what it would do, unless it is already confirmed. */
    warning(
      targetId: string,
      effect: VisitorUseTransition["condition"] | undefined,
      {
        use,
        breaking,
        killed,
        torn,
      }: { use: string; breaking?: boolean; killed?: boolean; torn?: "brought" | "authored" },
    ): WorldCommandAppend | undefined {
      if (confirmed) return;
      const target = visitorItemById(act.policy, targetId)!;
      if (
        !killed &&
        !torn &&
        !(breaking && effect?.broken) &&
        !target.irreversible &&
        !target.irreversibleUses?.some((declared) => declared === use)
      )
        return;
      const verb = effect?.broken ? "break" : effect?.consumed ? "consume" : "change";
      const reason = killed
        ? `This will end ${target.name}’s life.`
        : torn
          ? `This will tear up ${target.name} for good: ${
              torn === "brought"
                ? "its file and words are erased and can’t be brought back"
                : "nobody in this world can view or play it again"
            }.`
          : `This will permanently ${verb} ${target.name}.`;
      return ask(reason);
    },
  };
}
