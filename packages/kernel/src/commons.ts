import {
  applyCommonsFact,
  COMMONS_MAX_ADMITTED,
  COMMONS_MAX_OWNERS,
  type CommonsFact,
  type CommonsPolicy,
  type CommonsState,
  claimTerm,
  commonsStanding,
} from "@clockgrove/domain";
import type { VisitorMap } from "./visitors.js";

export type CommonsAction =
  | { readonly kind: "claim" }
  | { readonly kind: "keep" }
  | { readonly kind: "release"; readonly spaceId: string }
  | {
      readonly kind: "build";
      readonly exit: string;
      readonly returnExit: string;
      readonly name: string;
      readonly description: string;
    }
  | {
      readonly kind: "describe";
      readonly spaceId: string;
      readonly name: string;
      readonly description: string;
    }
  | { readonly kind: "share"; readonly spaceId: string; readonly personaId: string }
  | {
      readonly kind: "access";
      readonly spaceId: string;
      readonly entry: "open" | "invited";
      readonly admit?: readonly string[];
    }
  | { readonly kind: "make"; readonly recipeId: string }
  | {
      readonly kind: "name";
      readonly objectId: string;
      readonly name: string;
      readonly description: string;
    }
  | { readonly kind: "propose"; readonly settingId: string; readonly optionId: string }
  | { readonly kind: "vote"; readonly proposalId: string; readonly choice: "yes" | "no" };

export interface CommonsActor {
  readonly personaId: string;
  readonly roles: readonly string[];
  readonly spaceId: string;
}

export type CommonsRefusalCode =
  | "no-commons"
  | "not-builder"
  | "not-resident"
  | "not-claimable"
  | "owned"
  | "has-claim"
  | "not-owner"
  | "exit-taken"
  | "no-lot"
  | "invalid-text"
  | "unknown-space"
  | "already-shared"
  | "owners-full"
  | "admit-full"
  | "same-exit"
  | "unknown-recipe"
  | "short-materials"
  | "unknown-object"
  | "not-maker"
  | "unknown-setting"
  | "unknown-option"
  | "no-change"
  | "proposal-open"
  | "unknown-proposal"
  | "already-voted";

export type CommonsDecision =
  | { readonly ok: true; readonly fact: CommonsFact; readonly commons: CommonsState }
  | { readonly ok: false; readonly code: CommonsRefusalCode; readonly reason: string };

type Refusal = Extract<CommonsDecision, { ok: false }>;
type Setting = CommonsPolicy["settings"][number];

const empty: CommonsState = {
  owners: [],
  rooms: [],
  consumed: [],
  objects: [],
  settings: [],
  proposals: [],
  made: 0,
  proposed: 0,
};

const BUILDER_ACTIONS = new Set([
  "claim",
  "keep",
  "release",
  "build",
  "describe",
  "share",
  "access",
]);
const invalidText = "Give a name of at most 64 characters and a description of at most 512.";

function refuse(code: CommonsRefusalCode, reason: string): Refusal {
  return { ok: false, code, reason };
}

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The public name of a space: a built room's own name, else the map's name with its article. */
function spaceName(policy: VisitorMap, commons: CommonsState, spaceId: string): string {
  const room = commons.rooms.find((entry) => entry.spaceId === spaceId);
  if (room) return room.name;
  const space = policy.spaces.find((entry) => entry.id === spaceId);
  if (!space) return "That place";
  return space.proper || space.article === undefined
    ? space.name
    : `${space.article} ${space.name}`;
}

function cleanText(value: string, max: number): string | undefined {
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max && !trimmed.includes("\0") ? trimmed : undefined;
}

function ownersOf(commons: CommonsState, spaceId: string): readonly string[] {
  return commons.owners.find((entry) => entry.spaceId === spaceId)?.personaIds ?? [];
}

function currentOption(commons: CommonsState, setting: Setting): string {
  return (
    commons.settings.find((entry) => entry.settingId === setting.id)?.optionId ?? setting.initial
  );
}

function notOwner(policy: VisitorMap, commons: CommonsState, spaceId: string): Refusal {
  const name = spaceName(policy, commons, spaceId);
  return ownersOf(commons, spaceId).length === 0
    ? refuse("not-owner", `No one owns ${name}; build from a space you own.`)
    : refuse(
        "not-owner",
        `${capitalized(name)} belongs to someone else; its owner may share it with you.`,
      );
}

function decide(
  policy: VisitorMap,
  rules: CommonsPolicy,
  commons: CommonsState,
  actor: CommonsActor,
  action: CommonsAction,
  occupied: (spaceId: string) => boolean,
): CommonsFact | Refusal {
  const { personaId } = actor;
  const named = (spaceId: string) => capitalized(spaceName(policy, commons, spaceId));
  const owns = (spaceId: string) => ownersOf(commons, spaceId).includes(personaId);
  switch (action.kind) {
    case "claim": {
      const spaceId = actor.spaceId;
      const plot = rules.claimable.includes(spaceId);
      if (!plot && !commons.rooms.some((room) => room.spaceId === spaceId))
        return refuse("not-claimable", `${named(spaceId)} cannot be claimed.`);
      if (ownersOf(commons, spaceId).length > 0)
        return refuse("owned", `${named(spaceId)} already has an owner.`);
      if (plot && rules.claimable.some(owns))
        return refuse("has-claim", "You already hold a plot.");
      return { action: "claim", personaId, spaceId };
    }
    case "keep": {
      const { spaceId } = actor;
      if (!owns(spaceId)) return notOwner(policy, commons, spaceId);
      return { action: "keep", personaId, spaceId };
    }
    case "release": {
      // An owner may give up a claim from anywhere; what stood there ends with its last owner.
      const { spaceId } = action;
      const owners = ownersOf(commons, spaceId);
      if (owners.length === 0) return refuse("unknown-space", "That is not a place you own.");
      if (!owners.includes(personaId)) return notOwner(policy, commons, spaceId);
      const rule = owners.length > 1 ? "stays" : (rules.claims?.standing ?? "stays");
      const standing = commonsStanding(commons, spaceId, rule, occupied(spaceId));
      return { action: "release", personaId, spaceId, standing };
    }
    case "build": {
      const fromSpaceId = actor.spaceId;
      if (!owns(fromSpaceId)) return notOwner(policy, commons, fromSpaceId);
      const exit = cleanText(action.exit, 64);
      const returnExit = cleanText(action.returnExit, 64);
      const name = cleanText(action.name, 64);
      const description = cleanText(action.description, 512);
      if (!exit || !returnExit || !name || !description) return refuse("invalid-text", invalidText);
      if (exit === returnExit)
        return refuse(
          "same-exit",
          `The way in and the way back are both called ${exit}; give them different names.`,
        );
      const from = commonsVisitorMap(policy, commons, personaId, 0n).spaces.find(
        (entry) => entry.id === fromSpaceId,
      );
      if (from?.exits.some((entry) => entry.name === exit))
        return refuse("exit-taken", `${named(fromSpaceId)} already has an exit called ${exit}.`);
      const lot = rules.lots.find((id) => !commons.rooms.some((room) => room.spaceId === id));
      if (lot === undefined) return refuse("no-lot", "Every lot in this world is built.");
      return {
        action: "build",
        personaId,
        spaceId: lot,
        fromSpaceId,
        exit,
        returnExit,
        name,
        description,
      };
    }
    case "describe":
    case "access":
    case "share": {
      const { spaceId } = action;
      const known =
        action.kind === "share"
          ? ownersOf(commons, spaceId).length > 0
          : commons.rooms.some((room) => room.spaceId === spaceId);
      if (!known) return refuse("unknown-space", "That is not a place you can change.");
      if (!owns(spaceId)) return notOwner(policy, commons, spaceId);
      if (action.kind === "share") {
        const owners = ownersOf(commons, spaceId);
        if (owners.includes(action.personaId))
          return refuse("already-shared", `${named(spaceId)} is already shared with them.`);
        if (owners.length >= COMMONS_MAX_OWNERS)
          return refuse(
            "owners-full",
            `${named(spaceId)} already has ${COMMONS_MAX_OWNERS} owners, the most a place may have.`,
          );
        // A plot shared is a plot held: the one-plot rule binds the recipient too.
        if (
          rules.claimable.includes(spaceId) &&
          rules.claimable.some((id) => ownersOf(commons, id).includes(action.personaId))
        )
          return refuse("has-claim", "They already hold a plot.");
        return { action: "share", personaId, spaceId, sharedWith: action.personaId };
      }
      if (action.kind === "access") {
        const admitted = action.admit
          ? [...new Set(action.admit)].sort()
          : [...(commons.rooms.find((room) => room.spaceId === spaceId)?.admitted ?? [])];
        if (admitted.length > COMMONS_MAX_ADMITTED)
          return refuse(
            "admit-full",
            `A room may admit at most ${COMMONS_MAX_ADMITTED} people by invitation.`,
          );
        return { action: "access", personaId, spaceId, entry: action.entry, admitted };
      }
      const name = cleanText(action.name, 64);
      const description = cleanText(action.description, 512);
      if (!name || !description) return refuse("invalid-text", invalidText);
      return { action: "describe", personaId, spaceId, name, description };
    }
    case "make": {
      const recipe = rules.recipes.find((entry) => entry.id === action.recipeId);
      if (!recipe) return refuse("unknown-recipe", "There is no such recipe.");
      for (const input of recipe.inputs) {
        const material = rules.materials.find((entry) => entry.id === input.material);
        const used = commons.consumed.find((entry) => entry.material === input.material);
        if ((material?.quantity ?? 0) - (used?.quantity ?? 0) < input.quantity)
          return refuse(
            "short-materials",
            `Not enough ${material?.name ?? input.material} remains.`,
          );
      }
      return {
        action: "make",
        personaId,
        objectId: `made-${commons.made + 1}`,
        recipeId: recipe.id,
        spaceId: actor.spaceId,
        name: recipe.name,
        description: recipe.description,
        consumed: recipe.inputs
          .map(({ material, quantity }) => ({ material, quantity }))
          .sort((left, right) => (left.material < right.material ? -1 : 1)),
      };
    }
    case "name": {
      const made = commons.objects.find((entry) => entry.objectId === action.objectId);
      if (!made) return refuse("unknown-object", "There is no such thing.");
      if (made.makerId !== personaId) return refuse("not-maker", "Only its maker may name it.");
      const name = cleanText(action.name, 64);
      const description = cleanText(action.description, 512);
      if (!name || !description) return refuse("invalid-text", invalidText);
      return { action: "name", personaId, objectId: made.objectId, name, description };
    }
    case "propose": {
      const setting = rules.settings.find((entry) => entry.id === action.settingId);
      if (!setting) return refuse("unknown-setting", "There is no such setting.");
      const option = setting.options.find((entry) => entry.id === action.optionId);
      if (!option) return refuse("unknown-option", `${setting.name} has no such option.`);
      if (currentOption(commons, setting) === option.id)
        return refuse("no-change", `${setting.name} is already ${option.label}.`);
      if (commons.proposals.some((entry) => entry.settingId === setting.id))
        return refuse("proposal-open", `A proposal on ${setting.name} is already open.`);
      return {
        action: "propose",
        personaId,
        proposalId: `proposal-${commons.proposed + 1}`,
        settingId: setting.id,
        optionId: option.id,
      };
    }
    case "vote": {
      const proposal = commons.proposals.find((entry) => entry.proposalId === action.proposalId);
      if (!proposal) return refuse("unknown-proposal", "There is no such open proposal.");
      if (proposal.yes.includes(personaId) || proposal.no.includes(personaId))
        return refuse("already-voted", "You have already voted on this.");
      const yes = proposal.yes.length + (action.choice === "yes" ? 1 : 0);
      const no = proposal.no.length + (action.choice === "no" ? 1 : 0);
      const outcome =
        yes >= rules.quorum && yes > no
          ? "passed"
          : no >= rules.quorum && no >= yes
            ? "failed"
            : "open";
      return {
        action: "vote",
        personaId,
        proposalId: proposal.proposalId,
        choice: action.choice,
        outcome,
        settingId: proposal.settingId,
        optionId: proposal.optionId,
      };
    }
  }
}

/** `fact` with the term it records when the pack counts it as tending a space its actor owns. */
function withTerm(rules: CommonsPolicy, commons: CommonsState, fact: CommonsFact): CommonsFact {
  if (fact.action === "build") {
    // The new room is a claim of its own, whether or not building tends the space built from.
    const term = claimTerm(rules.claims, "claim");
    if (term === undefined) return fact;
    const tends = claimTerm(rules.claims, "build") !== undefined;
    return { ...fact, term, ...(tends && { tends: true as const }) };
  }
  if (
    fact.action === "make" &&
    !ownersOf(commons, fact.spaceId).some((owner) => owner === fact.personaId)
  )
    return fact;
  const term = claimTerm(rules.claims, fact.action);
  return term === undefined ? fact : { ...fact, term };
}

/**
 * Decide one commons action; on success return the fact and the state after applying it. `occupied`
 * says whether anything physical lies in a space, so a room given up there does not clear.
 */
export function decideCommons(
  policy: VisitorMap,
  commons: CommonsState | undefined,
  actor: CommonsActor,
  action: CommonsAction,
  occupied: (spaceId: string) => boolean = () => false,
): CommonsDecision {
  const rules = policy.commons;
  if (!rules) return refuse("no-commons", "This world has no commons.");
  if (BUILDER_ACTIONS.has(action.kind)) {
    if (!actor.roles.some((role) => rules.builderRoles.includes(role)))
      return refuse("not-builder", "Only builders may change places here.");
  } else if (!actor.roles.some((role) => rules.residentRoles.includes(role)))
    return refuse("not-resident", "Only residents may do that here.");
  const settled = decide(policy, rules, commons ?? empty, actor, action, occupied);
  if ("ok" in settled) return settled;
  const decided = withTerm(rules, commons ?? empty, settled);
  return { ok: true, fact: decided, commons: applyCommonsFact(commons, decided) };
}

/**
 * The visitor map moves read for one persona: built rooms, their exits, entry and opening hours.
 * Closures govern entry only. Given the persona's `anchor`, neither the space they stand in nor,
 * when that is a built room, the space it was built from is closed to them, so a change of access
 * or hours never strands anyone: the return exits always lead back toward the declared map. A room
 * that cleared under them is bare ground they may stand on, with one way out, to the entry space.
 */
export function commonsVisitorMap<P extends VisitorMap>(
  policy: P,
  commons: CommonsState | undefined,
  personaId: string,
  simulationTime: bigint,
  anchor?: string,
): P {
  const rules = policy.commons;
  if (!rules) return policy;
  const state = commons ?? empty;
  const way = new Set<string>();
  if (anchor !== undefined) {
    way.add(anchor);
    const from = state.rooms.find((entry) => entry.spaceId === anchor)?.fromSpaceId;
    if (from !== undefined) way.add(from);
  }
  const closed = new Map<string, string>();
  for (const setting of rules.settings) {
    const option = setting.options.find((entry) => entry.id === currentOption(state, setting));
    const day = BigInt(setting.dayLengthMs);
    const at = Number((((simulationTime % day) + day) % day) as bigint);
    if (option && !(at >= option.opensAtMs && at < option.closesAtMs))
      closed.set(setting.spaceId, setting.closedReason);
  }
  return {
    ...policy,
    spaces: policy.spaces.map((space) => {
      const room = state.rooms.find((entry) => entry.spaceId === space.id);
      const added = state.rooms
        .filter((entry) => entry.fromSpaceId === space.id)
        .map((entry) => ({ name: entry.exit, to: entry.spaceId }));
      let next = added.length > 0 ? { ...space, exits: [...space.exits, ...added] } : space;
      if (room) {
        const { denyEntry: _denied, article: _article, proper: _proper, ...open } = next;
        const welcome =
          room.entry === "open" ||
          ownersOf(state, room.spaceId).includes(personaId) ||
          room.admitted.includes(personaId);
        next = {
          ...open,
          name: room.name,
          description: room.description,
          exits: [...open.exits, { name: room.returnExit, to: room.fromSpaceId }],
          ...(!welcome &&
            !way.has(room.spaceId) && {
              denyEntry: `${room.name} is open only to those its owners invite.`,
            }),
        };
      }
      if (!room && space.id === anchor && rules.lots.includes(space.id)) {
        const { denyEntry: _denied, ...bare } = next;
        next = { ...bare, exits: [{ name: "out", to: policy.entrySpaceId }] };
      }
      const reason = closed.get(space.id);
      return reason === undefined || way.has(space.id) ? next : { ...next, denyEntry: reason };
    }),
  } as P;
}
