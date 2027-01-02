import type { VisitorEntity } from "../../visitor-policy.js";

/** The parts of a visitor entity and mobility policy that say whether a visitor could move it. */
interface MovableEntity {
  readonly id: string;
  readonly name: string;
  readonly light?: VisitorEntity["light"];
  readonly toolUses?: readonly string[];
  readonly visitorUses?: readonly string[];
  readonly media?: unknown;
}
interface MovableBinding {
  readonly scopeType: string;
  readonly scopeId: string;
  readonly rules: Readonly<Partial<Record<string, string>>>;
}

/**
 * Why a visitor's action could pick up, put away, give, use or use up `entity`, or undefined when
 * none could. `archetype` is the mobility profile of its seeded archetype, where one is known.
 */
export function characterEntityMovable(
  entity: MovableEntity,
  bindings: readonly MovableBinding[] = [],
  archetype?: { readonly mobility: string; readonly container?: unknown },
): string | undefined {
  if (entity.light) return "a light";
  if (entity.toolUses?.length) return "a tool";
  if (entity.visitorUses?.length) return "something a visitor uses";
  if (entity.media) return "media a visitor can carry";
  if (archetype?.container) return "a container";
  if (archetype && archetype.mobility !== "anchored") return "portable";
  if (
    bindings.some(
      (binding) =>
        binding.scopeType === "object" &&
        binding.scopeId === entity.id &&
        Object.values(binding.rules).includes("allow"),
    )
  )
    return "portable";
  return undefined;
}

/** The refusal for a character whose entity a visitor could move. */
export function movableCharacterMessage(entity: MovableEntity, why: string) {
  return `character ${entity.id} stands as entity "${entity.name}" (${entity.id}), which is ${why}; a character must be something no visitor can move or use up`;
}
