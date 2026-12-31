import { amountKind, materialRules, type WorldBehaviorPolicy } from "@clockgrove/domain";
import { forEachEntry, type PolicyConflicts, unreadIn } from "../errors.js";
import { type PlainFactRecord, VISITOR_BODY } from "../facts.js";
import type { VisitorPolicy } from "../visitor-policy.js";
import { carryingRules, type RoleActor } from "./living-roles.js";

/** Physical uses depend on resolved actors and facts, independently of authored toolUses. */
export function checkGameNeeds(
  policy: VisitorPolicy,
  path: string,
  report: PolicyConflicts["report"],
  actors: ReadonlyMap<string, RoleActor>,
  facts: readonly PlainFactRecord[],
  behavior: WorldBehaviorPolicy | null,
  awaitingProposals = false,
) {
  const needs = policy.games?.some((game) => game.needs?.length);
  const meals: string[] = [];
  if (policy.tiredness?.easeOnEat) meals.push(path + ".tiredness.easeOnEat");
  forEachEntry(policy.bodies, ({ tiredness }, i) => {
    if (tiredness !== false && tiredness?.easeOnEat)
      meals.push(`${path}.bodies[${i}].tiredness.easeOnEat`);
  });
  if (!needs && !meals.length) return;
  const bodies = policy.bodies ?? [{ id: VISITOR_BODY }];
  if (unreadIn(policy).has("mobility")) return;
  const { canCarry, unsure } = carryingRules(policy, actors);
  const values = new Map(facts.map((row) => [`${row.subject}\n${row.fact}`, row]));
  const fact = (id: string, name: PlainFactRecord["fact"]) => values.get(`${id}\n${name}`)?.value;
  const material = (id: string) => {
    const actor = actors.get(id);
    const value = fact(id, "material");
    // Only absent rows can be proposed. Sealed and unanswered rows stay unavailable.
    const pending = (name: string) => awaitingProposals && !values.has(`${id}\n${name}`);
    if (!actor?.material && !fact(id, "mass") && !pending("mass")) {
      if (!behavior || !amountKind(behavior, actor?.resourceKind)?.mass) return;
    }
    if (typeof value === "string") return value;
    return actor?.material;
  };
  const tools = policy.entities.filter(({ id }) => {
    const actor = actors.get(id);
    const profile = policy.mobility?.archetypes.find((item) => item.id === actor?.kind);
    return !actor?.character && profile && profile.mobility !== "anchored";
  });
  function usable(use: string, target: string): boolean {
    if (policy.uses?.some((entry) => entry.name === use && entry.spaceId === target)) return true;
    const actor = actors.get(target);
    if (!actor) return false;
    const tool = (fits: (id: string) => boolean) =>
      tools.some(({ id }) => id !== target && fits(id));
    switch (use) {
      case "strike":
        return (
          (policy.entities.some(
            (item) => item.id === target && item.visitorUses?.includes("strike"),
          ) &&
            policy.entities.some(
              (item) => item.id !== target && item.toolUses?.includes("strike"),
            )) ||
          usable("hit", target)
        );
      case "tear":
        return tools.some((item) => item.id === target && item.media);
      case "hit":
      case "mend": {
        if (actor.character)
          return (
            use === "hit" && !!policy.playerNeeds?.harmSteps?.blow && tool((id) => !!material(id))
          );
        if (values.get(`${target}\ncondition`)?.status === "sealed") return false;
        const kind = material(target);
        if (!kind || !tool((id) => !!material(id))) return false;
        if (use === "hit") return !policy.entities.find((item) => item.id === target)?.protected;
        if (values.get(`${target}\nmass`)?.status === "sealed") return false;
        return bodies.some(({ id }) => {
          const knows = fact(id, "mends");
          return (
            Array.isArray(knows) &&
            (knows.includes(kind) || knows.includes(materialRules(kind, behavior?.amounts).skill))
          );
        });
      }
      case "lead":
        return (
          actor.character &&
          fact(actor.kind, "led") === "comes" &&
          tool((id) => fact(id, "serves") === "lead")
        );
      case "feed": {
        const eats = fact(actor.kind, "eats");
        return (
          actor.character &&
          Array.isArray(eats) &&
          (tool((id) => eats.includes(fact(id, "food"))) ||
            !!behavior?.amounts?.kinds.some((kind) => kind.food && eats.includes(kind.food)))
        );
      }
      case "bind":
        return (
          actor.character &&
          (tool((id) => fact(id, "serves") === "bandage") ||
            !!behavior?.amounts?.kinds.some((kind) => kind.serves === "bandage"))
        );
      default:
        return true; // Authored tool uses were checked with the declaration.
    }
  }
  if (meals.length) {
    const hasMeal = policy.entities.some(({ id, visitorUses, heldToolUses }) => {
      const actor = actors.get(id);
      if (!actor?.space) return false;
      if (policy.playerNeeds && actor.resourceKind === "food" && canCarry(id)) return true;
      if (actor.character && usable("feed", id)) return true;
      if (!actor.material || !visitorUses?.includes("consume")) return false;
      const edible =
        actor.resourceKind === "food" ||
        (behavior && amountKind(behavior, actor.resourceKind)?.food) ||
        fact(id, "food");
      return (
        edible &&
        policy.entities.some(
          (item) =>
            item.id !== id &&
            item.toolUses?.includes("consume") &&
            actors.get(item.id)?.material &&
            (!heldToolUses?.includes("consume") || canCarry(item.id)),
        )
      );
    });
    if (!hasMeal && !awaitingProposals && !unsure.size)
      for (const field of meals)
        report("INVALID_POLICY", field, "expected food that can be eaten, consumed or fed");
  }
  forEachEntry(policy.games, ({ needs }, i) => {
    needs?.forEach((need, j) => {
      const { when } = need;
      if ("tool" in need && !canCarry(need.tool))
        report(
          "INVALID_POLICY",
          `${path}.games[${i}].needs[${j}].tool`,
          "expected a carryable tool",
        );
      // A thing with a fault may be the tool or the target.
      if (when.kind === "use" && !unsure.size && !usable(when.use, when.targetId))
        report(
          "INVALID_POLICY",
          `${path}.games[${i}].needs[${j}].when.use`,
          "expected a possible visitor use on this target",
        );
    });
  });
}
