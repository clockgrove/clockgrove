import { type GameDeclaration, GUEST_PLAYER_ROLES } from "../../domain/src/index.js";
import type { VisitorPolicy } from "../../world-pack-sdk/src/index.js";
import type { PlayBranches } from "./play-branches.js";

// Guests have fixed roles. A member can qualify through any listed role
// and also have other roles that affect mobility. Choose the first qualifying
// role once, then branch lazily so combinations obey the opening budget.
function membershipChoices(policy: VisitorPolicy, { guests, roles }: GameDeclaration["players"]) {
  const bound = new Set(
    policy.mobility?.bindings.filter((b) => b.scopeType === "role").map((b) => b.scopeId),
  );
  for (const game of policy.games ?? [])
    for (const rule of game.starts?.roleBodies ?? []) bound.add(rule.role);
  const extra = [...bound].filter((role) => !GUEST_PLAYER_ROLES.includes(role));
  const choices = new Set<string>();
  if (guests !== false) choices.add("world-guest");
  // An implicit member is equivalent to a guest unless mobility distinguishes them.
  // Keep explicitly declared members visible in the opening witnesses.
  if (roles) {
    for (const role of roles) choices.add(role);
  } else if (guests === false || bound.has("world-guest")) choices.add("world-member");
  if (!roles || roles.includes("world-member")) {
    for (const role of extra) choices.add(role);
  }
  const primary = [...choices];
  return (opening: PlayBranches) => {
    const index = opening.pick("membership", primary.length);
    const first = primary[index]!;
    if (first === "world-guest") return GUEST_PLAYER_ROLES;
    if (first === "world-member") return [first];
    const selected = ["world-member", first];
    const earlier = new Set(primary.slice(0, index + 1));
    for (const role of extra) {
      if (earlier.has(role)) continue;
      if (opening.pick("membership", 2)) selected.push(role);
    }
    return selected;
  };
}

// One anonymous choice at each seat, however many anonymous people could
// fill it. Named people can fill only one seat, including late arrivals.
export function seating(
  policy: VisitorPolicy,
  players: number,
  admission: GameDeclaration["players"],
  opening: PlayBranches,
) {
  const membership = membershipChoices(policy, admission);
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
    const roles = membership(opening);
    return { persona, roles };
  });
}
