import type { VisitorPolicy } from "../../world-pack-sdk/src/index.js";
import type { PlayBranches } from "./play-branches.js";

// One anonymous choice at each seat, however many anonymous people could
// fill it. Named people can fill only one seat, including late arrivals.
export function seating(
  policy: VisitorPolicy,
  players: number,
  memberships: readonly (readonly string[])[],
  opening: PlayBranches,
) {
  const named = new Set(
    policy.mobility?.bindings.filter((b) => b.scopeType === "persona").map((b) => b.scopeId),
  );
  const available = [...named];
  let guest = 0;
  return Array.from({ length: players }, (_, i) => {
    const choice = opening.pick(i ? "companion" : "starter", available.length + 1);
    let persona: string;
    if (choice) persona = available.splice(choice - 1, 1)[0]!;
    else {
      do persona = `guest-${++guest}`;
      while (named.has(persona));
    }
    const roles = memberships[opening.pick("membership", memberships.length)]!;
    return { persona, roles };
  });
}
