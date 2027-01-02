import {
  amountKind,
  type GameCondition,
  returnExit,
  type WorldBehaviorPolicy,
} from "@clockgrove/domain";
import { forEachEntry, isFaulty, type PolicyConflicts, unreadIn } from "../errors.js";
import { uses as objectUses } from "../game/acts.js";
import { characterEntityMovable } from "../game/subjects/characters.js";
import type { VisitorPolicy } from "../visitor-policy.js";

const code = "INVALID_POLICY";

export interface RoleActor {
  kind: string;
  space?: string;
  resourceKind?: string;
  capacity?: number;
  character: boolean;
  material?: string;
}

export function carryingRules(policy: VisitorPolicy, actors?: ReadonlyMap<string, RoleActor>) {
  const profiles = new Map(policy.mobility?.archetypes.map((p) => [p.id, p]));
  /** Things with a reported fault of their own. What they can do is unknown, and no other fault. */
  const unsure = new Set(policy.entities.filter(isFaulty).map(({ id }) => id));
  function canCarry(
    id: string,
    action:
      | "pickup"
      | "give"
      | "crossSpace"
      | "placeInContainer"
      | "removeFromContainer"
      | "drop" = "pickup",
  ) {
    if (unsure.has(id)) return true;
    const actor = actors?.get(id);
    const profile = actor && profiles.get(actor.kind);
    if (
      actors &&
      (!actor?.space ||
        actor.character ||
        !profile ||
        profile.mobility === "anchored" ||
        (action === "crossSpace" && profile.mobility !== "world"))
    )
      return false;
    return !policy.mobility?.bindings.some((b) =>
      b.scopeType === "world"
        ? b.rules[action] !== "allow" || b.rules.moveWithinSpace === "deny"
        : (b.rules[action] === "deny" || b.rules.moveWithinSpace === "deny") &&
          ((b.scopeType === "object" && b.scopeId === id) ||
            (b.scopeType === "archetype" && b.scopeId === actor?.kind)),
    );
  }

  return { profiles, canCarry, unsure };
}

/** Check author-visible roles as soon as the policy is read. Pack validation adds
 * placement, mobility profiles and the processes that supply a burning light. */
export function checkLivingRoles(
  policy: VisitorPolicy,
  path: string,
  report: PolicyConflicts["report"],
  actors?: ReadonlyMap<string, RoleActor>,
  behavior?: WorldBehaviorPolicy,
  actKinds?: readonly string[],
) {
  const entities = new Map(policy.entities.map((e) => [e.id, e]));
  if (unreadIn(policy).has("mobility")) return;
  const { profiles, canCarry, unsure } = carryingRules(policy, actors);
  const residents = new Set<string>();
  const walkers = new Set(policy.residentRounds?.map((round) => round.actorId));
  function resident(id: string, at: string) {
    const entity = entities.get(id);
    if (!entity) return report(code, at, "expected a visitor entity");
    residents.add(id);
    if (unsure.has(id)) return;
    const actor = actors?.get(id);
    const profile = actor && profiles.get(actor.kind);
    // The kernel bars pickup of characters even when their own travel requires world mobility.
    const why = characterEntityMovable(
      entity,
      policy.mobility?.bindings,
      actor?.character && !profile?.container ? undefined : profile,
    );
    if (why) report(code, at, "a resident cannot be " + why);
    if (entity.discoverBy) report(code, at, "a resident cannot be hidden by discoverBy");
    if (entity.group) report(code, at, "a resident cannot be hidden in a group");
    if (entity.targetUses?.includes("consume")) report(code, at, "a resident cannot be consumed");
    if (actor?.resourceKind) report(code, at, "a resident cannot be a resource");
    if (actors && !actor?.space) report(code, at, "expected a placed resident");
  }
  forEachEntry(policy.knowHow, ({ knownBy, learnedBy }, i) => {
    const at = path + ".knowHow[" + i + "]";
    knownBy?.forEach((id, j) => resident(id, at + ".knownBy[" + j + "]"));
    learnedBy?.forEach(({ actorId }, j) => resident(actorId, at + ".learnedBy[" + j + "].actorId"));
  });
  forEachEntry(policy.residentRounds, ({ actorId }, i) =>
    resident(actorId, path + ".residentRounds[" + i + "].actorId"),
  );
  policy.residentDecisions?.forEach(({ actorId, choices }, i) => {
    const at = `${path}.residentDecisions[${i}]`;
    resident(actorId, at + ".actorId");
    if (walkers.has(actorId))
      choices.forEach(({ effect }, j) => {
        if (effect.kind === "go")
          report(
            code,
            `${at}.choices[${j}].effect.exit`,
            "a decision cannot divert a resident from a round",
          );
      });
  });
  forEachEntry(policy.games, ({ turns }, i) =>
    turns?.characters?.forEach(({ actorId }, j) => {
      const at = `${path}.games[${i}].turns.characters[${j}].actorId`;
      resident(actorId, at);
      if (turns.pieces.includes(actorId))
        report(code, at, "a seated character cannot be a playing piece");
    }),
  );
  // World behavior can assign a character a role without giving it a manner.
  // Only entities exposed to visitors have visitor affordances to check.
  const cast = new Set(behavior?.stances?.characters.map(({ actorId }) => actorId));
  for (const { residentId } of policy.commons?.voters ?? []) cast.add(residentId);
  const posting = policy.commons?.postingId && entities.get(policy.commons.postingId);
  if (posting && (posting.discoverBy || posting.group))
    report(code, path + ".commons.postingId", "the posting must be visible");
  for (const { actorId, pricing } of behavior?.shops?.listings ?? []) {
    cast.add(actorId);
    if (pricing?.dissent) cast.add(pricing.dissent.actorId);
  }
  for (const { actorId } of behavior?.shops?.playerOffers ?? []) cast.add(actorId);
  for (const { owner } of behavior?.ownership?.belongings ?? [])
    if (owner?.kind === "character") cast.add(owner.objectId);
  for (const { members } of behavior?.ownership?.households ?? [])
    for (const member of members) cast.add(member);

  forEachEntry(policy.entities, ({ id, manner, pursuitMs }, i) => {
    if (pursuitMs) {
      const at = `${path}.entities[${i}].pursuitMs`;
      resident(id, at);
      if (walkers.has(id)) report(code, at, "a pursuer cannot follow a fixed round");
    }
    // An unavailable line only customizes a reply when someone cannot talk.
    if (manner) resident(id, `${path}.entities[${i}].manner`);
    else if (cast.has(id) && !residents.has(id)) resident(id, `${path}.entities[${i}].id`);
    forEachEntry(manner?.trusts, ({ resident: other }, j) => {
      if (other !== id && entities.has(other))
        resident(other, `${path}.entities[${i}].manner.trusts[${j}].resident`);
    });
  });

  // A gift permission alone does not identify a resident to the player.
  forEachEntry(policy.residentRounds, ({ steps }, i) =>
    forEachEntry(steps, (step, j) => {
      const at = `${path}.residentRounds[${i}].steps[${j}]`;
      if (step.kind === "give") resident(step.recipientId, at + ".recipientId");
      if (step.kind === "strike" && step.targetId) resident(step.targetId, at + ".targetId");
    }),
  );

  function portable(id: string, at: string, light = false) {
    const entity = entities.get(id);
    if (unsure.has(id) && !residents.has(id)) return;
    if (!entity || residents.has(id) || (light && !entity.light))
      report(code, at, light ? "expected a portable light" : "expected a carryable thing");
    if (!canCarry(id) || (light && !canCarry(id, "crossSpace")))
      report(code, at, "expected a placed, movable thing");
  }

  const spent = new Map<string, string>();
  function spend(id: string, at: string) {
    if (spent.has(id)) report(code, at, "already committed at " + spent.get(id));
    spent.set(id, at);
  }
  const banks = new Map<string, string>();
  forEachEntry(policy.games, ({ score }, i) =>
    score?.points.forEach(({ when, bank }, j) => {
      if (bank && when.is === "thing-inside") {
        banks.set(when.thing, when.container);
        spend(when.thing, `${path}.games[${i}].score.points[${j}].when.thing`);
      }
    }),
  );

  forEachEntry(policy.entities, ({ manner }, i) => {
    if (!manner?.promise?.want) return;
    const want = manner.promise.want;
    const at = `${path}.entities[${i}].manner.promise.want`;
    // An archetype request is satisfiable by any one of its available instances.
    if (!entities.has(want) && !actors) {
      if (profiles.get(want)?.mobility === "anchored") report(code, at, "expected a movable kind");
      return;
    }
    const candidates = entities.has(want)
      ? [want]
      : policy.entities.filter((e) => actors?.get(e.id)?.kind === want).map((e) => e.id);
    const gifts = candidates.filter(
      (id) => !residents.has(id) && !spent.has(id) && canCarry(id) && canCarry(id, "give"),
    );
    if (!gifts.length && (entities.has(want) || !unsure.size))
      report(code, at, "expected an available, movable gift");
    const only = gifts[0]!;
    if (
      gifts.length === 1 &&
      manner.keeps?.some((key) => key === only || key === actors?.get(only)?.kind)
    )
      spend(only, at);
  });
  function available(id: string, at: string, light = false) {
    portable(id, at, light);
    if (spent.has(id)) report(code, at, "already committed at " + spent.get(id));
  }
  forEachEntry(policy.spaces, ({ exits }, i) =>
    forEachEntry(exits, ({ requires }, j) => {
      if (requires?.state === "burning")
        available(requires.entityId, `${path}.spaces[${i}].exits[${j}].requires.entityId`, true);
    }),
  );
  forEachEntry(policy.residentRounds, ({ steps }, i) =>
    forEachEntry(steps, (step, j) => {
      if (!("objectId" in step) || step.kind === "strike") return;
      const at = `${path}.residentRounds[${i}].steps[${j}]`;
      available(step.objectId, at + ".objectId");
      if (step.kind === "swap") {
        available(step.leaveId, at + ".leaveId");
        if (!canCarry(step.leaveId, "drop"))
          report(code, at + ".leaveId", "expected a thing the resident can leave");
      }
    }),
  );

  // The journal identifies uses by what the tool did, even when several share one clock length.
  const uses: string[] = policy.entities.flatMap((item) => item.toolUses ?? []);
  // Named variants that share a clock length still have their own meaning in lessons.
  const variants = new Set([
    "condition",
    "harm-agreement",
    "eat",
    "drink",
    "wear",
    "remove",
    "observe",
    "treat",
    "injure",
    "lasting",
    "fatal",
    "sing",
    "hum",
    "whistle",
    "call",
    "knock",
    "clap",
    "noise",
  ]);
  const named = new Map((policy.uses ?? []).map((use) => [use.name, use]));
  const accessible = (id: string) =>
    policy.spaces.some((s) => s.id === id && s.denyEntry === undefined);
  forEachEntry(policy.uses, (use, i) => {
    const at = path + ".uses[" + i + "]";
    const { name, targetId, spaceId, tools } = use;
    uses.push(name);
    if (actKinds?.includes(name) || variants.has(name))
      report(code, at + ".name", name + " clashes with a built-in act");
    const target = targetId && actors ? actors.get(targetId) : undefined;
    if (targetId && !unsure.has(targetId)) {
      if (actors && (!target?.space || !accessible(target.space)))
        report(code, at + ".targetId", "expected a target placed in a visitor space");
      const change = use.opens ? "opened" : use.takes ? "consumed" : undefined;
      const rule = policy.stateConditions?.find(
        (c) => c.entityId === targetId && c.state === change,
      );
      if (rule?.dark)
        report(
          code,
          at + ".name",
          "the state condition requires darkness but a named use needs sight",
        );
      if (rule?.actions && !rule.actions.includes(name))
        report(code, at + ".name", "the state condition on " + change + " excludes this use");
      if (
        use.requires === "opened" &&
        !entities.get(targetId)?.visitorUses?.includes("open") &&
        !policy.uses?.some((other) => other.targetId === targetId && other.opens)
      )
        report(code, at + ".requires", "no declared use opens this target");
      if ((use.opens || use.takes) && (target?.character || residents.has(targetId)))
        report(code, at + ".targetId", "a use cannot open or spend a character");
      if (use.takes && actors && (!behavior || !amountKind(behavior, target?.resourceKind)))
        report(code, at + ".takes", "expected a target with a declared amount kind");
      if (use.takes && target?.capacity !== undefined && use.takes > target.capacity)
        report(code, at + ".takes", "more units than the target can hold");
    }
    const room = spaceId ?? target?.space;
    if (
      tools &&
      !tools.some((id) => {
        if (unsure.has(id)) return true;
        if (use.held && (!canCarry(id) || residents.has(id))) return false;
        if (!actors) return true;
        const tool = actors.get(id);
        return (
          tool?.space &&
          accessible(tool.space) &&
          (room === tool.space ||
            canCarry(id, "crossSpace") ||
            (targetId && canCarry(targetId, "crossSpace")))
        );
      })
    )
      report(code, at + ".tools", "no listed tool can reach the target as required");
  });
  if (policy.playerNeeds?.harmSteps?.blow) uses.push("strike");
  const acts = new Set([...(actKinds ?? []), "wait", "hit", "mend", ...uses]);
  // Some actions share a clock length but teach their own lesson.
  if (actKinds && policy.knowHow) {
    const practice = new Set([...acts, ...objectUses, ...variants]);
    forEachEntry(policy.knowHow, ({ workedOutBy }, i) => {
      if (workedOutBy?.kind === "act" && !practice.has(workedOutBy.act))
        report(
          code,
          path + ".knowHow[" + i + "].workedOutBy.act",
          "expected a visitor act or action kind",
        );
    });
  }
  const directed = new Set([
    "pickup",
    "drop",
    "give",
    "placeInContainer",
    "removeFromContainer",
    "light",
    "extinguish",
    "hide",
    "shove",
    "tear",
    "hit",
    "mend",
    "examine",
    "fasten",
    "unfasten",
    "force",
    "bar",
    "brace",
    "lift",
    "write",
    "play",
    ...uses,
  ]);
  const latchesRead = !unreadIn(policy).has("fastenings") && !policy.fastenings?.some(isFaulty);
  function canTarget(act: string, thing: string) {
    const use = named.get(act);
    if (use) return (use.targetId ?? use.spaceId) === thing;
    if (unsure.has(thing)) return true;
    const entity = entities.get(thing);
    const way = () => policy.spaces.some((room) => room.exits.some((exit) => exit.name === thing));
    switch (act) {
      case "pickup":
      case "drop":
      case "give":
      case "placeInContainer":
      case "removeFromContainer":
        return (
          entity &&
          !residents.has(thing) &&
          canCarry(thing, act) &&
          (act === "removeFromContainer" || canCarry(thing))
        );
      case "fasten":
      case "unfasten":
        return (
          !latchesRead ||
          policy.fastenings?.some(({ on }) =>
            "entityId" in on
              ? on.entityId === thing
              : on.exit === thing || returnExit(policy.spaces, on.spaceId, on.exit) === thing,
          )
        );
      case "force":
      case "pry":
        // A brace can hold a passage without a latch. Ordinary tool use also permits prying.
        return (
          !latchesRead ||
          way() ||
          policy.fastenings?.some(({ on }) => "entityId" in on && on.entityId === thing) ||
          (act === "pry" &&
            entity?.targetUses?.includes("pry") &&
            entity.visitorUses?.includes("pry"))
        );
      case "write":
        return thing.startsWith("brought.");
      case "play":
        return thing.startsWith("brought.") || entity?.media;
      case "brace":
        return way();
      case "light":
      case "extinguish":
        return entity?.light;
      default:
        return directed.has(act);
    }
  }
  function checkActName(act: string, at: string, thing?: string) {
    if (actKinds && (!acts.has(act) || act === "use"))
      report(code, at, "expected a living act or declared tool use");
    if (
      thing === undefined &&
      (act === "fasten" || act === "unfasten") &&
      latchesRead &&
      !policy.fastenings?.length
    )
      report(code, at, "expected a declared fastening");
  }
  function checkAct(when: GameCondition, at: string) {
    switch (when.is) {
      case "not":
        checkAct(when.of, at + ".of");
        break;
      case "all":
      case "any":
        when.of.forEach((part, i) => checkAct(part, at + ".of[" + i + "]"));
        break;
      case "acted":
        checkActName(when.act, at + ".act", when.thing);
        if (when.thing !== undefined && !canTarget(when.act, when.thing))
          report(code, at + ".thing", "this act cannot target that subject");
        break;
    }
  }
  forEachEntry(policy.commons?.terms, (term, i) => {
    const at = path + ".commons.terms[" + i + "]";
    term.acts?.names.forEach((act, j) => checkActName(act, at + ".acts.names[" + j + "]"));
  });
  function goal(when: GameCondition, at: string, ending: boolean, destination?: string) {
    switch (when.is) {
      case "all":
      case "any": {
        const room =
          when.is === "all" ? when.of.find((part) => part.is === "player-in")?.space : undefined;
        when.of.forEach((child, i) =>
          goal(child, at + ".of[" + i + "]", ending, room ?? destination),
        );
        break;
      }
      case "dropped":
        available(when.thing, at + ".thing");
        if (
          !canCarry(when.thing, "drop") ||
          (actors &&
            when.space &&
            actors.get(when.thing)?.space !== when.space &&
            !canCarry(when.thing, "crossSpace"))
        )
          report(code, at + ".thing", "expected a thing that can be dropped there");
        break;
      case "thing-in":
        if (
          actors &&
          !unsure.has(when.thing) &&
          actors.get(when.thing)?.space !== when.space &&
          !residents.has(when.thing)
        ) {
          available(when.thing, at + ".thing");
          if (!canCarry(when.thing, "crossSpace"))
            report(code, at + ".thing", "expected a thing that can leave its room");
        }
        break;
      case "player-holds":
        // A standalone find is an optional point, not a delivery. The route report
        // can mark it unattainable, and finding it can precede a permanent deposit.
        if (ending || destination) {
          available(when.thing, at + ".thing");
          if (
            destination &&
            actors &&
            actors.get(when.thing)?.space !== destination &&
            !canCarry(when.thing, "crossSpace")
          )
            report(code, at + ".thing", "expected a thing that can reach the destination");
        }
        break;
      case "thing-inside": {
        if (banks.get(when.thing) === when.container) portable(when.thing, at + ".thing");
        else available(when.thing, at + ".thing");
        if (!canCarry(when.thing, "placeInContainer"))
          report(code, at + ".thing", "expected a thing that can be put away");
        const actor = actors?.get(when.container);
        if (
          when.thing === when.container ||
          (actors &&
            !unsure.has(when.container) &&
            (!actor?.space || !profiles.get(actor.kind)?.container))
        )
          report(code, at + ".container", "expected a separate placed container");
        break;
      }
      case "thing-state":
        if (when.state === "burning" && !unsure.has(when.thing) && !entities.get(when.thing)?.light)
          report(code, at + ".thing", "expected a light");
        break;
    }
  }
  forEachEntry(policy.games, ({ score, endings, actRules }, i) => {
    const game = `${path}.games[${i}]`;
    actRules?.forEach(({ when }, j) => checkAct(when, `${game}.actRules[${j}].when`));
    score?.points.forEach(({ when }, j) => {
      const at = `${game}.score.points[${j}].when`;
      checkAct(when, at);
      goal(when, at, false);
    });
    endings.forEach(({ when }, j) => {
      const at = `${game}.endings[${j}].when`;
      checkAct(when, at);
      goal(when, at, true);
    });
  });
  if (actors && policy.playerNeeds?.dangers)
    checkFuelSources(policy, path, report, actors, behavior?.processes ?? []);
}

function checkFuelSources(
  policy: VisitorPolicy,
  path: string,
  report: PolicyConflicts["report"],
  actors: ReadonlyMap<string, RoleActor>,
  processes: NonNullable<WorldBehaviorPolicy["processes"]>,
) {
  const lights = new Set(
    policy.entities.filter((entity) => entity.light).map((entity) => entity.id),
  );
  const fuels = new Set(
    processes.flatMap(({ command }) =>
      command.type === "amount.settle" &&
      command.payload.change === "use" &&
      command.payload.when?.burning &&
      lights.has(command.payload.objectId)
        ? [command.payload.kind]
        : [],
    ),
  );
  const sources = new Set(
    processes.flatMap(({ command }) =>
      command.type === "amount.settle" &&
      command.payload.change === "make" &&
      fuels.has(command.payload.kind)
        ? [actors.get(command.payload.objectId)?.space]
        : [],
    ),
  );
  policy.playerNeeds?.dangers?.forEach(({ spaceId }, i) => {
    if (sources.has(spaceId))
      report(
        code,
        `${path}.playerNeeds.dangers[${i}].spaceId`,
        "a refill source must be outside danger",
      );
  });
}
