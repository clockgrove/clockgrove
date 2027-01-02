import {
  applyCommonsFact,
  COMMONS_MAX_ADMITTED,
  COMMONS_MAX_OWNERS,
  type CommonsFact,
  type CommonsPolicy,
  type CommonsProposal,
  type CommonsState,
  type CommonsTerms,
  claimTerm,
  commonsOutcome,
  commonsStanding,
  findEntity,
  type GamesState,
  isCharacter,
  onGameSide,
  recipeAllowance,
  residentPersona,
  sideHolding,
  type VisitorBody,
  type WorldState,
} from "@clockgrove/domain";
import { isSightless } from "../body-senses.js";
import { commonsVisitorMap, currentOption, cutsPassage, empty, ownersOf } from "../commons-map.js";
import type { VisitorFamily } from "../family.js";
import type { VisitorMap } from "../map.js";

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
  | { readonly kind: "exclude" | "unexclude"; readonly spaceId: string; readonly personaId: string }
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
  readonly targetPositions?: readonly string[];
  readonly entities?: WorldState["entities"];
  readonly residentId?: string;
  readonly world?: WorldState;
  readonly now?: bigint;
  readonly visitors?: readonly Participant[];
  readonly games?: GamesState;
  readonly personaId: string;
  readonly roles: readonly string[];
  readonly spaceId: string;
}

export type CommonsRefusalCode =
  | "terms"
  | "room-limit"
  | "cooldown"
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
  | "cuts-passage"
  | "same-exit"
  | "unknown-recipe"
  | "recipe-limit"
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

const BUILDER_ACTIONS = new Set([
  "claim",
  "keep",
  "release",
  "build",
  "describe",
  "share",
  "access",
  "exclude",
  "unexclude",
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
  if (isSightless(policy)) return "that place";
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

function notOwner(policy: VisitorMap, commons: CommonsState, spaceId: string): Refusal {
  const name = spaceName(policy, commons, spaceId);
  return ownersOf(commons, spaceId).length === 0
    ? refuse("not-owner", `No one owns ${name}; build from a space you own.`)
    : refuse(
        "not-owner",
        `${capitalized(name)} belongs to someone else; its owner may share it with you.`,
      );
}

type Participant = {
  readonly personaId: string;
  readonly roles?: readonly string[];
  readonly activity?: VisitorBody["activity"];
};

function termsFor(rules: CommonsPolicy, commons: CommonsState, action: CommonsTerms["action"]) {
  const terms = rules.terms?.filter((term) => term.action === action);
  return (
    terms?.find(({ when }) => {
      if (!when) return false;
      const setting = rules.settings.find((s) => s.id === when.settingId);
      return setting && currentOption(commons, setting) === when.optionId;
    }) ?? terms?.find((term) => !term.when)
  );
}

function missing(
  terms: CommonsTerms | undefined,
  roles: readonly string[],
  activity: VisitorBody["activity"],
  now: bigint,
) {
  const reasons: string[] = [];
  if (terms?.signedIn && roles.includes("world-guest")) reasons.push("Sign in to do this.");
  const days = (terms?.days ?? 0) - (activity?.days ?? 0);
  if (days > 0) reasons.push(`Be active on ${days} more world ${days === 1 ? "day" : "days"}.`);
  if (terms?.acts) {
    const { names, count } = terms.acts;
    const left =
      count -
      (activity?.counts.reduce(
        (sum, item) => sum + (names.includes(item.act) ? item.count : 0),
        0,
      ) ?? 0);
    if (left > 0)
      reasons.push(
        `Complete ${left} more ${left === 1 ? "act" : "acts"} from this list: ${names.join(", ")}.`,
      );
  }
  if (
    terms?.withinMs !== undefined &&
    (activity?.lastAt === undefined || now - activity.lastAt > BigInt(terms.withinMs))
  )
    reasons.push(`Complete an act within the last ${terms.withinMs} world milliseconds.`);
  return reasons.join(" ");
}

/** Only the looker's shortfall is public to them. Membership freezes at proposal time. */
export function commonsVoteReason(
  rules: CommonsPolicy,
  commons: CommonsState,
  actor: Omit<CommonsActor, "spaceId">,
  proposal?: CommonsProposal,
) {
  if (
    actor.residentId &&
    actor.personaId === residentPersona(actor.residentId) &&
    rules.voters?.some((v) => v.residentId === actor.residentId)
  )
    return proposal && !proposal.electorate.includes(actor.personaId)
      ? "You were not in this vote."
      : "";
  if (!actor.roles.some((role) => rules.residentRoles.includes(role)))
    return "Only residents may do that here.";
  if (proposal?.electorate.includes(actor.personaId)) return "";
  const activity = actor.visitors?.find((v) => v.personaId === actor.personaId)?.activity;
  const reason = missing(termsFor(rules, commons, "vote"), actor.roles, activity, actor.now ?? 0n);
  return (
    reason ||
    (proposal ? "You gained a say after this proposal opened. You can vote on the next one." : "")
  );
}

function electorate(rules: CommonsPolicy, commons: CommonsState, actor: CommonsActor) {
  const voters = new Set([actor.personaId]);
  for (const { residentId } of rules.voters ?? [])
    if (actor.entities && isCharacter(findEntity(actor.entities, residentId)))
      voters.add(residentPersona(residentId));
  const terms = termsFor(rules, commons, "vote");
  for (const { personaId, activity, roles = activity?.roles } of actor.visitors ?? []) {
    if (
      roles?.some((role) => rules.residentRoles.includes(role)) &&
      !missing(terms, roles, activity, actor.now ?? 0n)
    )
      voters.add(personaId);
  }
  return [...voters].sort();
}

function decide(
  policy: VisitorMap,
  rules: CommonsPolicy,
  commons: CommonsState,
  actor: CommonsActor,
  action: CommonsAction,
  occupied: (spaceId: string) => boolean,
): CommonsFact | Refusal {
  const { personaId, now = 0n } = actor;
  if (action.kind === "claim" || action.kind === "build") {
    const terms = termsFor(rules, commons, action.kind);
    if (terms) {
      const reason = missing(
        terms,
        actor.roles,
        actor.visitors?.find((v) => v.personaId === personaId)?.activity,
        now,
      );
      if (reason) return refuse("terms", reason);
    }
  }
  if (
    action.kind === "build" ||
    (action.kind === "claim" && commons.rooms.some((room) => room.spaceId === actor.spaceId)) ||
    (action.kind === "share" && commons.rooms.some((room) => room.spaceId === action.spaceId))
  ) {
    const limit = termsFor(rules, commons, "build")?.maxRooms;
    const recipient = action.kind === "share" ? action.personaId : personaId;
    if (
      limit !== undefined &&
      commons.rooms.filter((room) => ownersOf(commons, room.spaceId).includes(recipient)).length >=
        limit
    )
      return refuse(
        "room-limit",
        limit === 0 ? "Building is closed." : `A person may hold at most ${limit} built rooms.`,
      );
  }
  const named = (spaceId: string) => capitalized(spaceName(policy, commons, spaceId));
  const held = (spaceId: string) => sideHolding(actor.games, "place", spaceId);
  const owns = (spaceId: string, who = personaId) => {
    const side = held(spaceId);
    if (!side) return ownersOf(commons, spaceId).includes(who);
    return onGameSide(actor.games, side, who, policy.gameActor);
  };
  if ((action.kind === "release" || action.kind === "share") && held(action.spaceId))
    return refuse("not-owner", "That place belongs to a side.");
  if (action.kind === "build" && held(actor.spaceId) && !owns(actor.spaceId))
    return refuse("not-owner", "That place belongs to another side.");
  switch (action.kind) {
    case "claim": {
      const spaceId = actor.spaceId;
      const plot = rules.claimable.includes(spaceId);
      if (!plot && !commons.rooms.some((room) => room.spaceId === spaceId))
        return refuse("not-claimable", `${named(spaceId)} cannot be claimed.`);
      if (held(spaceId) || ownersOf(commons, spaceId).length > 0)
        return refuse("owned", `${named(spaceId)} already has an owner.`);
      if (plot && rules.claimable.some((id) => owns(id)))
        return refuse("has-claim", "You already hold a plot.");
      return { action: "claim", personaId, spaceId };
    }
    case "keep": {
      const { spaceId } = actor;
      if (!ownersOf(commons, spaceId).includes(personaId))
        return notOwner(policy, commons, spaceId);
      return { action: "keep", personaId, spaceId };
    }
    case "release": {
      // An owner may give up a claim from anywhere; what stood there ends with its last owner.
      const { spaceId } = action;
      const owners = ownersOf(commons, spaceId);
      if (owners.length === 0) return refuse("unknown-space", "That is not a place you own.");
      if (!owners.includes(personaId)) return notOwner(policy, commons, spaceId);
      const rule = owners.length > 1 ? "stays" : (rules.claims?.standing ?? "stays");
      const standing = commonsStanding(commons, spaceId, rule, () => occupied(spaceId));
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
      const lot = rules.lots.find(
        (id) => !held(id) && !commons.rooms.some((room) => room.spaceId === id),
      );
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
    case "exclude":
    case "unexclude": {
      const { spaceId, personaId: targetId } = action;
      const claim = commons.owners.find((owner) => owner.spaceId === spaceId);
      if (!claim?.personaIds.includes(personaId)) return notOwner(policy, commons, spaceId);
      if (claim.personaIds.includes(targetId))
        return refuse("already-shared", "You cannot exclude someone who holds this place.");
      const excluded = !!claim.excluded?.includes(targetId);
      if (excluded === (action.kind === "exclude"))
        return refuse(
          "no-change",
          excluded ? "They are already excluded." : "They are not excluded.",
        );
      if (
        action.kind === "exclude" &&
        cutsPassage(policy, commons, spaceId, targetId, actor.targetPositions ?? [])
      )
        return refuse(
          "cuts-passage",
          "That would cut off the only way to another place or the way back.",
        );
      return action.kind === "exclude"
        ? { action: action.kind, personaId, spaceId, targetId, entrySpaceId: policy.entrySpaceId }
        : { action: action.kind, personaId, spaceId, targetId };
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
          rules.claimable.some((id) => owns(id, action.personaId))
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
      if (recipe.limit && !actor.world)
        return refuse("recipe-limit", "The recipe needs the world clock.");
      const allowance = actor.world && recipeAllowance(recipe, actor.world, personaId);
      if (allowance?.remaining === 0)
        return refuse(
          "recipe-limit",
          `You have made your share of ${recipe.name}. It renews at simulation time ${allowance.renewsAt} ms.`,
        );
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
        ...(allowance && { renewsAt: allowance.renewsAt }),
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
      const reason = commonsVoteReason(rules, commons, actor);
      if (reason) return refuse("terms", reason);
      const setting = rules.settings.find((entry) => entry.id === action.settingId);
      if (!setting) return refuse("unknown-setting", "There is no such setting.");
      const option = setting.options.find((entry) => entry.id === action.optionId);
      if (!option) return refuse("unknown-option", `${setting.name} has no such option.`);
      if (currentOption(commons, setting) === option.id)
        return refuse("no-change", `${setting.name} is already ${option.label}.`);
      if (commons.proposals.some((entry) => entry.settingId === setting.id))
        return refuse("proposal-open", `A proposal on ${setting.name} is already open.`);
      const until = commons.cooldowns?.find((c) => c.settingId === setting.id)?.until;
      if (until && now < BigInt(until))
        return refuse("cooldown", `The decision stands until world time ${until}.`);
      const voters = electorate(rules, commons, actor);
      const { quorum } = rules;
      const needed =
        typeof quorum === "number"
          ? quorum
          : Number(
              (BigInt(quorum.share) * BigInt(voters.length) + BigInt(quorum.outOf) - 1n) /
                BigInt(quorum.outOf),
            );
      return {
        action: "propose",
        electorate: voters,
        needed,
        at: String(now),
        closesAt: String(now + BigInt(rules.votingMs ?? 86_400_000)),
        cooldownMs: rules.cooldownMs ?? 0,
        personaId,
        proposalId: `proposal-${commons.proposed + 1}`,
        settingId: setting.id,
        optionId: option.id,
      };
    }
    case "vote": {
      const proposal = commons.proposals.find((entry) => entry.proposalId === action.proposalId);
      if (!proposal) return refuse("unknown-proposal", "There is no such open proposal.");
      if (now >= BigInt(proposal.closesAt))
        return refuse("unknown-proposal", "This proposal has closed.");
      const reason = commonsVoteReason(rules, commons, actor, proposal);
      if (reason) return refuse("terms", reason);
      if (proposal.yes.includes(personaId) || proposal.no.includes(personaId))
        return refuse("already-voted", "You have already voted on this.");
      const yes = proposal.yes.length + (action.choice === "yes" ? 1 : 0);
      const no = proposal.no.length + (action.choice === "no" ? 1 : 0);
      const outcome = commonsOutcome(proposal, yes, no);
      return {
        action: "vote",
        at: String(now),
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
    const tends =
      ownersOf(commons, fact.fromSpaceId).includes(fact.personaId) &&
      claimTerm(rules.claims, "build") !== undefined;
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
    // Any holder may give up their share or decide exclusions.
    const byOwner =
      (action.kind === "release" || action.kind === "exclude" || action.kind === "unexclude") &&
      ownersOf(commons ?? empty, action.spaceId).includes(actor.personaId);
    if (!byOwner && !actor.roles.some((role) => rules.builderRoles.includes(role)))
      return refuse("not-builder", "Only builders may change places here.");
  } else if (!actor.roles.some((role) => rules.residentRoles.includes(role)))
    return refuse("not-resident", "Only residents may do that here.");
  const settled = decide(policy, rules, commons ?? empty, actor, action, occupied);
  if ("ok" in settled) return settled;
  const decided = withTerm(rules, commons ?? empty, settled);
  return { ok: true, fact: decided, commons: applyCommonsFact(commons, decided) };
}

declare module "../family.js" {
  interface VisitorFamilies {
    commons: true;
  }
}

export const commonsFamily: VisitorFamily<"commons"> = {
  id: "commons",
  lengths: {
    claim: 60_000,
    keep: 0,
    release: 0,
    exclude: 0,
    unexclude: 0,
    build: 3_600_000,
    describe: 60_000,
    share: 60_000,
    access: 60_000,
    make: 600_000,
    name: 60_000,
    propose: 60_000,
    vote: 60_000,
    "tell-vote": 60_000,
  },
};
