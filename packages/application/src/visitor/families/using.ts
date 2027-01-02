import { decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import { createWorldState, isCharacter, type WorldState } from "@clockgrove/domain";
import {
  actingHolder,
  decideNamedUse,
  decideVisitorShove,
  decideVisitorUse,
  type RecordedUse,
  replayVisitorUse,
  tearThing,
  usableProperty,
  validSpeechText,
} from "@clockgrove/kernel";
import { PartitionStateIntegrityError } from "../../partition-state.js";
import type { WorldCommandAppend } from "../../world-command/types.js";
import { heldBy, refused, settling, type VisitorAct } from "../act.js";
import { confirmationOf, confirming } from "../confirming.js";
import type { DamageNotice } from "../damage.js";
import { deedOfUse, perceiveUse, perceivingUse, type RecordedDeed } from "../deeds.js";
import { VISITOR_USE } from "../events.js";
import type { VisitorFamily } from "../family.js";
import { findOperands } from "../finding.js";
import { actThing, type Work, work } from "../handling.js";
import { afterSupportChange, guardedPickup, settlingGone } from "../mobility.js";
import { offer, offersFrom } from "../offers.js";
import { holdsOnly, joined, textsIn } from "../reading.js";
import { heldSkillTarget } from "../skill.js";
import { tooTired, worked } from "../working.js";

export const VISITOR_SHOVE = "visitor.shove";

/** Tears up or breaks a photo, recording or film in hand: recorded as a use, `tear`, that no tool made. */
export const VISITOR_TEAR = "visitor.tear";

type ObjectUse = { readonly toolId?: ObjectId; readonly targetId: ObjectId; readonly use: string };

declare module "../family.js" {
  interface VisitorFamilies {
    using:
      | { readonly shove: { characterId: ObjectId } | { objectId: ObjectId } }
      | { readonly objectUse: ObjectUse; readonly confirmCommandId?: string }
      | { readonly tear: { readonly target: string }; readonly confirmCommandId?: string };
  }
}

export type VisitorUsePayload = RecordedUse & {
  /** The character that did it because the visitor asked; absent, the visitor did. */
  readonly asked?: ObjectId;
  readonly confirmed?: true;
  readonly irreversible?: true;
  readonly deed?: RecordedDeed;
  readonly work?: Work;
  readonly revision: string;
  readonly simulationTime: string;
};

export function replayRecordedUse(state: WorldState, payload: unknown): WorldState {
  const use = payload as VisitorUsePayload;
  if (
    use.revision !== (state.revision + 1n).toString() ||
    BigInt(use.simulationTime) < state.simulationTime
  )
    throw new PartitionStateIntegrityError("revision-mismatch");
  return createWorldState({
    ...replayVisitorUse(state, use),
    revision: state.revision + 1n,
    simulationTime: BigInt(use.simulationTime) as WorldState["simulationTime"],
  });
}

/** Commits a use that left `after`, with the deed it did and what residents perceived of it. */
function recordUse(
  act: VisitorAct,
  after: WorldState,
  facts: Omit<VisitorUsePayload, "work" | "deed" | "revision" | "simulationTime">,
  check?: (notices: readonly DamageNotice[]) => WorldCommandAppend | undefined,
): WorldCommandAppend {
  const result =
    facts.use === "shove"
      ? ({ ok: true, state: after, notices: [] } as const)
      : afterSupportChange(
          act,
          after,
          act.current.possessions,
          act.eventId,
          facts.use !== "tear" && facts.condition?.broken ? facts.targetId : undefined,
        );
  if (!result.ok) return refused(result);
  const warning = check?.(result.notices);
  if (warning) return warning;
  const next = createWorldState({ ...result.state, revision: act.state.revision + 1n });
  const deed = !facts.place && deedOfUse({ ...act, after: next }, facts);
  const payload: VisitorUsePayload = {
    ...(deed && { deed }),
    ...facts,
    ...((facts.toolId || facts.after) &&
      work(
        act,
        facts.use === "strike" ? "struck" : "used",
        facts.place ? undefined : facts.targetId,
        facts.toolId,
      )),
    revision: next.revision.toString(),
    simulationTime: next.simulationTime.toString(),
  };
  const append = act.append(VISITOR_USE, payload, {
    simulationTime: next.simulationTime,
    settlement: { ...settling(act), action: { kind: "use", after: next } },
    ...(result.notices.length ? settlingGone(act, next) : { changed: next }),
    notices: result.notices,
    receipt: {
      ...(!facts.after && { actText: useResult(act, payload) }),
      ...(facts.lost && { lost: facts.lost }),
      ...(facts.after && { after: facts.after }),
    },
  });
  return result.notices.length ? act.perceiveEvents(append) : perceivingUse(act, append, next);
}

function useResult(act: VisitorAct, facts: VisitorUsePayload) {
  const target = facts.place ? "this place" : actThing(act, facts.targetId);
  const tool = facts.toolId ? " with " + actThing(act, facts.toolId) : "";
  switch (facts.use) {
    case "tear":
      return `You tore up ${target}.`;
    case "shove":
      return `You shoved ${target}.`;
    case "strike":
      return `You struck ${target}${tool}.`;
    case "pry":
      return `You pried at ${target}${tool}.`;
    case "open":
      return `You opened ${target}${tool}.`;
    case "consume":
      return `You consumed ${target}.`;
    default:
      return `You used ${target}${tool}.`;
  }
}

/** Warned of first, whether named or found in a player's own words: nothing brings the file back. */
function tear(act: VisitorAct, target: string, confirmCommandId?: string): WorldCommandAppend {
  // What it holds is the live world's too, and can't be put back there.
  if (act.locked.physicalBranch)
    return refused({
      code: "policy-denied",
      reason: "Nothing can be torn up in a preview: what it holds belongs to the live world.",
    });
  const torn = tearThing(act.eventId, act.policy, act.current, act, target);
  if (!torn.ok) return refused(torn);
  const { targetId, condition, use } = torn.transition;
  const confirm = confirming(act, { targetId }, confirmCommandId !== undefined, { anyScene: true });
  if (!confirm.matches()) return confirm.mismatch();
  const warned = confirm.warning(targetId, condition, {
    use,
    torn: torn.mediaId === undefined ? "authored" : "brought",
  });
  return warned ?? recordUse(act, torn.state, { confirmed: true, ...torn.transition });
}

export const usingFamily: VisitorFamily<"using"> = {
  id: "using",
  checksGuards: true,
  commands: [VISITOR_SHOVE, VISITOR_USE, VISITOR_TEAR],
  events: [VISITOR_USE],
  perceived: true,
  decode({ type, payload }) {
    if (type === VISITOR_SHOVE)
      return holdsOnly(payload, "characterId")
        ? joined({ shove: { characterId: decodeOpaqueId(payload.characterId, "ObjectId") } })
        : holdsOnly(payload, "objectId")
          ? joined({ shove: { objectId: decodeOpaqueId(payload.objectId, "ObjectId") } })
          : undefined;
    if (type === VISITOR_TEAR) {
      const { target, confirmCommandId: _, ...rest } = payload;
      return holdsOnly({ ...rest, target }, "target") && validSpeechText(target)
        ? joined({ tear: { target }, ...confirmationOf(payload) })
        : undefined;
    }
    const confirmation = confirmationOf(payload);
    const { use } = payload;
    if (
      Object.keys(payload).length !== (confirmation ? 4 : 3) + Number("toolId" in payload) ||
      !("targetId" in payload) ||
      typeof use !== "string"
    )
      return undefined;
    const objectUse = {
      ...("toolId" in payload && { toolId: decodeOpaqueId(payload.toolId, "ObjectId") }),
      targetId: decodeOpaqueId(payload.targetId, "ObjectId"),
      use,
    };
    return joined({ objectUse, ...confirmation });
  },
  offers: offersFrom(({ act, things, words }) => {
    // A tool and its target together can give away a puzzle. Name only the activity.
    let suggested = false;
    function useOffer(action: { use: string; targetId: string; toolId?: string }, says: string) {
      const listed = offer({ kind: "use", ...action }, says, VISITOR_USE, action);
      if (!words || suggested || !act.locked.holdings || !act.locked.visitorAnchor) return listed;
      const prepared = prepareUse(act, {
        use: action.use,
        targetId: decodeOpaqueId(action.targetId, "ObjectId"),
        ...(action.toolId && { toolId: decodeOpaqueId(action.toolId, "ObjectId") }),
      });
      if (typeof prepared !== "function") return listed;
      suggested = true;
      return { ...listed, suggestion: action.toolId ? "use a tool" : "use something here" };
    }
    return [
      ...things.flatMap(({ id, name, entity, loose, held }) => {
        if (entity.spaceId !== act.spaceId) return [];
        const available = loose && !held && !entity.heldBy;
        const resident = isCharacter(entity);
        // Keep the bounded referee menu from growing by every prop in the room.
        // A typed look (no words) lists them all.
        if (
          !resident &&
          (!available || (words && !words.toLowerCase().includes(name.toLowerCase())))
        )
          return [];
        const target = resident ? { characterId: id } : { objectId: id };
        return [offer({ kind: "shove", ...target }, `shove ${name}`, VISITOR_SHOVE, target)];
      }),
      ...(act.policy.uses ?? []).flatMap((rule) => {
        const targetId =
          rule.spaceId === act.spaceId
            ? rule.spaceId
            : things.find((item) => item.objectId === rule.targetId)?.id;
        if (!targetId) return [];
        const tools = rule.tools
          ? things.filter((item) => rule.tools?.includes(item.objectId))
          : [undefined];
        return tools.map((tool) => {
          const action = { use: rule.name, targetId, ...(tool && { toolId: tool.id }) };
          return useOffer(action, rule.before);
        });
      }),
      ...things.flatMap((tool) =>
        (usableProperty(act.state, tool.item, "toolUses") ?? []).flatMap((use) =>
          things.flatMap((target) =>
            target === tool || !usableProperty(act.state, target.item, "targetUses")?.includes(use)
              ? []
              : [
                  useOffer(
                    { toolId: tool.id, targetId: target.id, use },
                    `${use} ${target.name} with ${tool.name}`,
                  ),
                ],
          ),
        ),
      ),
      ...things.flatMap(({ id, name, held }) => {
        if (!held || act.locked.physicalBranch) return [];
        const torn = tearThing(act.eventId, act.policy, act.current, act, id);
        // One the pack's conditions stop now is still named: the refusal says why, in the author's words.
        if (!torn.ok && torn.code !== "state-condition") return [];
        const words = `tear up ${name} for good`;
        return [offer({ kind: "tear", target: id }, words, VISITOR_TEAR, { target: id })];
      }),
    ];
  }),
  reads: ({ payload }, { world }) =>
    world.structure ? undefined : { named: textsIn(payload), localVisitors: true },
  run(act, decided) {
    if ("shove" in decided) {
      const { shove } = decided;
      const result =
        "objectId" in shove
          ? decideVisitorShove(act.policy, act.current, act, shove.objectId, "thing")
          : decideVisitorShove(act.policy, act.current, act, shove.characterId);
      return result.ok ? recordUse(act, act.state, result.transition) : refused(result);
    }
    if ("tear" in decided) return tear(act, decided.tear.target, decided.confirmCommandId);
    const { objectUse, confirmCommandId } = decided;
    const use = prepareUse(act, objectUse, confirmCommandId);
    return typeof use === "function" ? use() : use;
  },
  replay: { [VISITOR_USE]: replayRecordedUse },
  // For every family that records a use.
  recover: (event) => perceiveUse(event, event.payload as VisitorUsePayload),
};

/** Decide against the current state, leaving recording to an actual command. */
function prepareUse(act: VisitorAct, objectUse: ObjectUse, confirmCommandId?: string) {
  const { policy, current } = act;
  const held = heldBy(act);
  if (!held.ok) return held.refusal;
  const rule = policy.uses?.find((rule) => rule.name === objectUse.use);
  if (rule) {
    let { toolId, targetId } = objectUse;
    if (rule.targetId) {
      const found = findOperands(act, targetId, toolId);
      if (!found.ok) return refused(found);
      targetId = found.first;
      toolId = found.other;
    } else if (toolId) {
      const found = findOperands(act, toolId);
      if (!found.ok) return refused(found);
      toolId = found.first;
    }
    const person = actingHolder(act);
    const settled = decideNamedUse(policy, current, { ...act, person }, rule, targetId, toolId);
    if (!settled.ok) return refused(settled);
    const facts = settled.transition;
    const denial = tooTired(act, person) ?? (facts.lost && guardedPickup(act, targetId));
    if (denial) return denial;
    const confirm = confirming(act, objectUse, confirmCommandId !== undefined);
    return () =>
      recordUse(
        worked(act, person, facts),
        settled.state,
        {
          ...facts,
          ...(rule.irreversible && { irreversible: true }),
          ...(confirmCommandId !== undefined && { confirmed: true }),
        },
        (notices) =>
          rule.irreversible
            ? confirm.falls(notices, rule.before + " cannot be undone.")
            : facts.place
              ? confirm.falls(notices)
              : confirm.warning(targetId, facts.condition, { use: rule.name }, notices),
      );
  }
  if (!objectUse.toolId) return refused({ code: "tool-unsupported", reason: "Choose a tool." });
  const found = findOperands(act, objectUse.toolId, objectUse.targetId);
  if (!found.ok) return refused(found);
  const action = { ...objectUse, toolId: found.first, targetId: found.other! };
  const protectedTarget = heldSkillTarget(act, {
    kind: "use",
    use: action.use,
    targetId: action.targetId,
  });
  if (protectedTarget) return protectedTarget;
  const confirm = confirming(act, objectUse, confirmCommandId !== undefined);
  const person = actingHolder(act);
  const settled = decideVisitorUse(
    policy,
    current,
    { ...act, person, resident: person.kind === "character" },
    action,
    act.eventId,
  );
  if (!settled.ok) return refused(settled);
  const { personaId: _persona, ...facts } = settled.transition;
  if (facts.use === "consume") {
    const denial = guardedPickup(act, facts.targetId);
    if (denial) return denial;
  }
  const tired = facts.use !== "consume" && tooTired(act, person);
  if (tired) return tired;

  return () =>
    recordUse(
      worked(act, person, facts),
      settled.state,
      {
        ...(confirmCommandId !== undefined && { confirmed: true }),
        ...facts,
      },
      (notices) =>
        confirm.warning(facts.targetId, facts.condition, { use: objectUse.use }, notices),
    );
}
