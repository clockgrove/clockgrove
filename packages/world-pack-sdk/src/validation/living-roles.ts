import type { GameCondition, WorldBehaviorPolicy } from "@clockgrove/domain";
import { fail } from "../errors.js";
import { characterEntityMovable } from "../game/subjects/characters.js";
import type { VisitorPolicy } from "../visitor-policy.js";

const code = "INVALID_POLICY";

export interface RoleActor {
  kind: string;
  space?: string;
  container: boolean;
  resource: boolean;
}

/** Check author-visible roles as soon as the policy is read. Pack validation adds
 * placement, mobility profiles and the processes that supply a burning light. */
export function checkLivingRoles(
  policy: VisitorPolicy,
  path: string,
  actors?: ReadonlyMap<string, RoleActor>,
  processes: WorldBehaviorPolicy["processes"] = [],
) {
  const entities = new Map(policy.entities.map((e) => [e.id, e]));
  const profiles = new Map(policy.mobility?.archetypes.map((p) => [p.id, p]));
  const residents = new Set<string>();
  function resident(id: string, at: string) {
    const entity = entities.get(id)!;
    const actor = actors?.get(id);
    const profile = actor && profiles.get(actor.kind);
    const why = characterEntityMovable(entity, policy.mobility?.bindings, profile);
    if (why) fail(code, at, "a resident cannot be " + why);
    if (
      entity.discoverBy ||
      entity.group ||
      entity.targetUses?.includes("consume") ||
      actor?.container ||
      actor?.resource
    )
      fail(code, at, "expected a visible, individual resident who cannot be carried or used up");
    if (actors && !actor?.space) fail(code, at, "expected a placed resident");
    residents.add(id);
  }
  policy.residentRounds?.forEach(({ actorId }, i) =>
    resident(actorId, path + ".residentRounds[" + i + "].actorId"),
  );
  policy.residentDecisions?.forEach(({ actorId, choices }, i) => {
    const at = `${path}.residentDecisions[${i}]`;
    resident(actorId, at + ".actorId");
    if (policy.residentRounds?.some((round) => round.actorId === actorId))
      choices.forEach(({ effect }, j) => {
        if (effect.kind === "go")
          fail(
            code,
            `${at}.choices[${j}].effect.exit`,
            "a decision cannot divert a resident from a round",
          );
      });
  });
  policy.games?.forEach(({ turns }, i) =>
    turns?.characters?.forEach(({ actorId }, j) => {
      const at = `${path}.games[${i}].turns.characters[${j}].actorId`;
      resident(actorId, at);
      if (turns.pieces.includes(actorId))
        fail(code, at, "a seated character cannot be a playing piece");
    }),
  );
  policy.entities.forEach(({ id, manner, unavailable }, i) => {
    if (manner || unavailable)
      resident(id, `${path}.entities[${i}].${manner ? "manner" : "unavailable"}`);
  });

  function portable(id: string, at: string, light = false) {
    const entity = entities.get(id);
    if (!entity || residents.has(id) || (light && !entity.light))
      fail(code, at, light ? "expected a portable light" : "expected a carryable thing");
    const actor = actors?.get(id);
    const profile = actor && profiles.get(actor.kind);
    if (actors && (!actor?.space || !profile || profile.mobility === "anchored"))
      fail(code, at, "expected a placed, movable thing");
    if (
      policy.mobility?.bindings.some(
        (b) =>
          b.rules.pickup === "deny" &&
          (b.scopeType === "world" ||
            (b.scopeType === "object" && b.scopeId === id) ||
            (b.scopeType === "archetype" && b.scopeId === actor?.kind)),
      )
    )
      fail(code, at, "pickup is denied");
  }

  const spent = new Map<string, string>();
  function spend(id: string, at: string) {
    if (spent.has(id)) fail(code, at, "already committed at " + spent.get(id));
    spent.set(id, at);
  }
  policy.entities.forEach(({ manner }, i) => {
    if (!manner?.promise) return;
    const id = manner.promise.want;
    const at = `${path}.entities[${i}].manner.promise.want`;
    if (!entities.has(id)) {
      if (
        profiles.get(id)?.mobility === "anchored" ||
        (actors &&
          !policy.entities.some((e) => {
            const actor = actors.get(e.id);
            return actor?.kind === id && actor.space;
          }))
      )
        fail(code, at, "expected a placed, movable example of the requested kind");
      return;
    }
    portable(id, at);
    const actor = actors?.get(id);
    if (manner.keeps?.some((key) => key === id || key === actor?.kind)) spend(id, at);
  });

  policy.games?.forEach(({ score }, i) =>
    score?.points.forEach(({ when, bank }, j) => {
      if (bank && when.is === "thing-inside")
        spend(when.thing, `${path}.games[${i}].score.points[${j}].when.thing`);
    }),
  );
  function available(id: string, at: string, light = false) {
    portable(id, at, light);
    if (spent.has(id)) fail(code, at, "already committed at " + spent.get(id));
  }
  policy.spaces.forEach(({ exits }, i) =>
    exits.forEach(({ requires }, j) => {
      if (requires?.state === "burning")
        available(requires.entityId, `${path}.spaces[${i}].exits[${j}].requires.entityId`, true);
    }),
  );
  policy.residentRounds?.forEach(({ steps }, i) =>
    steps.forEach((step, j) => {
      if (step.kind === "go" || step.kind === "strike") return;
      const at = `${path}.residentRounds[${i}].steps[${j}]`;
      available(step.objectId, at + ".objectId");
      if (step.kind === "swap") available(step.leaveId, at + ".leaveId");
    }),
  );

  function goal(when: GameCondition, at: string) {
    switch (when.is) {
      case "all":
      case "any":
        when.of.forEach((child, i) => goal(child, at + ".of[" + i + "]"));
        break;
      case "thing-in":
        if (actors && actors.get(when.thing)?.space !== when.space && !residents.has(when.thing))
          portable(when.thing, at + ".thing");
        break;
      case "player-holds":
        portable(when.thing, at + ".thing");
        break;
      case "thing-inside": {
        portable(when.thing, at + ".thing");
        const actor = actors?.get(when.container);
        if (
          when.thing === when.container ||
          (actors && (!actor?.space || !profiles.get(actor.kind)?.container))
        )
          fail(code, at + ".container", "expected a separate placed container");
        break;
      }
      case "thing-state":
        if (when.state === "burning" && !entities.get(when.thing)?.light)
          fail(code, at + ".thing", "expected a light");
        break;
    }
  }
  policy.games?.forEach(({ score, endings }, i) => {
    score?.points.forEach(({ when }, j) =>
      goal(when, `${path}.games[${i}].score.points[${j}].when`),
    );
    endings.forEach(({ when }, j) => goal(when, `${path}.games[${i}].endings[${j}].when`));
  });
  if (!actors || !policy.playerNeeds?.dangers) return;
  const fuels = new Set(
    processes.flatMap(({ command }) =>
      command.type === "amount.settle" &&
      command.payload.change === "use" &&
      command.payload.when?.burning &&
      entities.get(command.payload.objectId)?.light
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
  policy.playerNeeds.dangers.forEach(({ spaceId }, i) => {
    if (sources.has(spaceId))
      fail(
        code,
        `${path}.playerNeeds.dangers[${i}].spaceId`,
        "a refill source must be outside danger",
      );
  });
}
