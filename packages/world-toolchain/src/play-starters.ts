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
  const unrestricted = !roles || roles.includes("world-member");
  const extra = [...bound].filter((role) => !GUEST_PLAYER_ROLES.includes(role));
  const qualifying = (roles ?? []).filter((role) => !GUEST_PLAYER_ROLES.includes(role));
  const primary = guests === false ? [] : ["world-guest"];
  if (unrestricted) {
    // Without a guest-specific rule, the guest already represents a plain member.
    if (guests === false || bound.has("world-guest")) primary.push("world-member");
    primary.push(...new Set([...qualifying, ...extra]));
  } else primary.push(...qualifying);

  return (opening: PlayBranches) => {
    const first = primary[opening.pick("membership", primary.length)]!;
    if (first === "world-guest") return GUEST_PLAYER_ROLES;
    if (first === "world-member") return [first];
    const selected = ["world-member", first];
    for (const role of extra) {
      if (primary.includes(role) && primary.indexOf(role) <= primary.indexOf(first)) continue;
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
