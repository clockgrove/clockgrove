import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  canonicalBytes,
  type LivingScene,
  livingLook,
  lookAsVisitor,
  sha256Hex,
  type VisitorUseTransition,
  visitorHandle,
  visitorItemById,
} from "@clockgrove/kernel";
import type { WorldCommandAppend } from "../world-command/types.js";
import { refused, type VisitorAct } from "./act.js";
import type { DamageNotice } from "./damage.js";
import type { VisitorPayload } from "./family.js";

type FallNotice = { readonly change: Pick<DamageNotice["change"], "objectId" | "by" | "to"> };

/** The warned command an act confirms, when its payload names one. */
export function confirmationOf(payload: VisitorPayload) {
  return "confirmCommandId" in payload
    ? { confirmCommandId: decodeOpaqueId(payload.confirmCommandId, "CommandId") }
    : undefined;
}

/** Keep the receipt outside the family's exact action fields. */
export function withoutConfirmation(payload: VisitorPayload) {
  if (!confirmationOf(payload)) return payload;
  const { confirmCommandId: _, ...fields } = payload;
  return fields;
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
        act:
          command.type === "visitor.try"
            ? withoutConfirmation(command.payload as VisitorPayload)
            : named,
      }),
    );
  function warn(reason: string, fatalScene?: string): WorldCommandAppend {
    return {
      outcome: "rejected",
      visitorDenial: "policy-denied",
      events: [],
      projectionDelta: null,
      stableResult: {
        status: "refused",
        refusal: {
          code: "confirmation-required",
          path: "payload",
          reason,
          actHash: actHash(),
          ...(fatalScene && { fatalScene }),
        },
      },
    };
  }
  // A strike can warn about both its target and the load. Read the same pre-strike look once.
  let scene: LivingScene | undefined;
  function beforeFall(notices: readonly FallNotice[]) {
    if (!notices.some(({ change }) => change.to === "fallen")) return;
    if (scene) return scene;
    const {
      state,
      spaceId,
      policy,
      current: { possessions },
    } = act;
    const view = lookAsVisitor(policy, spaceId, state, possessions, act);
    if (view.ok)
      scene = livingLook({
        state,
        view,
        sight: { policy, observer: act, possessions, anchor: spaceId },
      });
    return scene;
  }
  return {
    warn,
    falls(notices: readonly FallNotice[], loss?: string): WorldCommandAppend | undefined {
      const matches = this.matches();
      if (confirmed && matches) return;
      const names = foreseeableFalls(act, beforeFall(notices), notices);
      if (names.length)
        return warn(`${loss ? loss + " " : ""}This will bring down ${names.join(", ")}.`);
      if (!matches) return this.mismatch();
      return loss ? warn(loss) : undefined;
    },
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
      { use, killed, torn }: { use: string; killed?: boolean; torn?: "brought" | "authored" },
      notices: readonly DamageNotice[] = [],
    ): WorldCommandAppend | undefined {
      const target = visitorItemById(act.policy, targetId)!;
      if (
        !killed &&
        !torn &&
        !effect?.broken &&
        !effect?.consumed &&
        !target.irreversible &&
        !target.irreversibleUses?.some((declared) => declared === use)
      )
        return this.falls(notices);
      const prior = beforeFall(notices);
      const namedTarget = prior ? prior.shown.get(targetId) : target;
      const name = namedTarget?.article
        ? `${namedTarget.article} ${namedTarget.name}`
        : (namedTarget?.name ?? (killed ? "the target" : "it"));
      const verb = effect?.broken ? "break" : effect?.consumed ? "consume" : "change";
      const reason = killed
        ? `This will end ${name}’s life.`
        : torn
          ? `This will tear up ${name} for good: ${
              torn === "brought"
                ? "its file and words are erased and can’t be brought back"
                : "nobody in this world can view or play it again"
            }.`
          : `This will permanently ${verb} ${name}.`;
      return this.falls(notices, reason);
    },
  };
}

/** A visible landing does not identify a load upstairs or an indistinguishable group member. */
function foreseeableFalls(
  act: VisitorAct,
  scene: LivingScene | undefined,
  notices: readonly FallNotice[],
) {
  if (!scene || scene.lighting.light === "dark") return [];
  const name = (id: string) => {
    const known = scene.shown.get(id);
    const item = known && visitorItemById(act.policy, id);
    if (!known || !item || known.id !== visitorHandle(act.policy, item)) return;
    return known.article ? `${known.article} ${known.name}` : known.name;
  };
  const names: string[] = [];
  const unforeseen = new Set<string>();
  for (const {
    change: { objectId, by, to },
  } of notices) {
    const part = name(objectId);
    if (!part || (by && (!name(by) || unforeseen.has(by)))) unforeseen.add(objectId);
    else if (to === "fallen") names.push(part);
  }
  return names;
}

/** Include the whole request (including a carried act's skill claim), except the receipt itself. */
export function confirmFalls(
  act: VisitorAct,
  notices: readonly DamageNotice[] = [],
  loss?: string,
) {
  const payload = act.request.command.payload as VisitorPayload;
  const confirmed = "confirmCommandId" in payload;
  if (!confirmed && !notices.length && !loss) return;
  return confirming(act, withoutConfirmation(payload), confirmed).falls(notices, loss);
}
