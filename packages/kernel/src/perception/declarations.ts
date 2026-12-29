import type { WorldPerceptionPolicy } from "../cognition/perceptions.js";

const memberships = new WeakMap<readonly string[], ReadonlySet<string>>();

export function declaredActors({
  actors,
}: Pick<WorldPerceptionPolicy, "actors">): ReadonlySet<string> {
  const existing = memberships.get(actors);
  if (existing) return existing;
  const ids = new Set(actors);
  if (Object.isFrozen(actors)) memberships.set(actors, ids);
  return ids;
}

/** The installed pack has already checked the references of these observer rules. */
export const installedRules = new WeakSet<object>();
