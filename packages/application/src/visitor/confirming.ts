import { decodeOpaqueId, sentenceName } from "@clockgrove/contracts";
import type { GameCondition } from "@clockgrove/domain";
import {
  canonicalBytes,
  type LivingScene,
  livingLook,
  lookAsVisitor,
  sha256Hex,
  usesUp,
  type VisitorMap,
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
  function warn(reason: string, fatalScene?: string, rule?: string): WorldCommandAppend {
    return {
      outcome: "rejected",
      visitorDenial: "policy-denied",
      events: [],
      projectionDelta: rule ? { rule } : null,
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
    return notices.some(({ change }) => change.to === "fallen") ? before() : undefined;
  }
  function before() {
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
        return warn(
          `${loss ? loss + " " : ""}This will bring down ${names.join(", ")}.`,
          undefined,
          "Warning before bringing a load down",
        );
      if (!matches) return this.mismatch();
      return loss ? warn(loss, undefined, "Confirmation of permanent loss") : undefined;
    },
    /** What a move breaks besides the thing in hand, by the names its visitor can see. */
    breaks(notices: readonly FallNotice[], inHand?: string) {
      const broken = notices.filter(
        ({ change }) => change.to === "broken" && change.objectId !== inHand,
      );
      if (!broken.length) return;
      const seen = before();
      const names = broken.flatMap(({ change }) => shownName(act, seen, change.objectId) ?? []);
      return `This will permanently break ${names.join(", ") || "something"}.`;
    },
    /** Warns of taking all there is of a thing its pack or a game would miss. */
    usingUp(
      used: readonly { readonly objectId: string; readonly quantity: number }[],
    ): WorldCommandAppend | undefined {
      if (!this.matches()) return this.mismatch();
      const last = used.filter(
        (part) => usesUp(act.state, part) && missed(act.policy, part.objectId),
      );
      if (confirmed || !last.length) return;
      const seen = before();
      const names = last.flatMap(({ objectId }) => shownName(act, seen, objectId) ?? []);
      return warn(
        `This will use up ${names.join(", ") || "it"} for good.`,
        undefined,
        "Confirmation before using the last supply",
      );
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
        !target.irreversibleUses?.some((declared) => declared === (use === "hit" ? "strike" : use))
      )
        return this.falls(notices);
      const prior = beforeFall(notices);
      const namedTarget = prior ? prior.shown.get(targetId) : target;
      const name = namedTarget ? sentenceName(namedTarget) : killed ? "the target" : "it";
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

/** Whether a thing is marked as one to keep, or some game turns on it. */
function missed(policy: VisitorMap, id: string) {
  const item = visitorItemById(policy, id);
  return (
    item?.irreversible ||
    item?.irreversibleUses?.includes("consume") ||
    item?.protected ||
    policy.games?.some(({ endings, score }) =>
      [...endings, ...(score?.points ?? [])].some(({ when }) => turnsOn(when, id)),
    )
  );
}

function turnsOn(when: GameCondition, id: string): boolean {
  if (when.is === "all" || when.is === "any") return when.of.some((one) => turnsOn(one, id));
  if (when.is === "not") return turnsOn(when.of, id);
  return "thing" in when && when.thing === id;
}

function shownName(act: VisitorAct, scene: LivingScene | undefined, id: string) {
  const known = scene?.shown.get(id);
  const item = known && visitorItemById(act.policy, id);
  if (!known || !item || known.id !== visitorHandle(act.policy, item)) return;
  return sentenceName(known);
}

/** A visible landing does not identify a load upstairs or an indistinguishable group member. */
function foreseeableFalls(
  act: VisitorAct,
  scene: LivingScene | undefined,
  notices: readonly FallNotice[],
) {
  if (!scene || scene.lighting.light === "dark") return [];
  const name = (id: string) => shownName(act, scene, id);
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
export function confirmFalls(act: VisitorAct, notices: readonly DamageNotice[] = []) {
  const payload = act.request.command.payload as VisitorPayload;
  const confirmed = "confirmCommandId" in payload;
  if (!confirmed && !notices.length) return;
  return confirming(act, withoutConfirmation(payload), confirmed).falls(notices);
}

/** A thing moved by hand can also break, or break what it is put into or falls on. */
export function confirmMove(
  act: VisitorAct,
  notices: readonly DamageNotice[] = [],
  /** The moved thing, when it is what breaks. */
  dropped?: string,
) {
  const payload = act.request.command.payload as VisitorPayload;
  const confirmed = "confirmCommandId" in payload;
  if (!confirmed && !notices.length) return;
  const confirm = confirming(act, withoutConfirmation(payload), confirmed);
  const loss = [
    dropped && "This will permanently break the dropped item.",
    confirm.breaks(notices, dropped),
  ];
  return confirm.falls(notices, loss.filter(Boolean).join(" ") || undefined);
}
