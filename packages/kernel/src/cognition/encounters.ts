// package-export: *

import type { BeliefRevisedPayload, RelationshipRevisedPayload } from "@clockgrove/contracts";
import type { TellPayload } from "../world/input.js";
import { tellOfDeed } from "./deeds.js";
import { holdsDeed, type RegardInput, regardFor } from "./regard.js";
import { relationshipsOn } from "./relationships.js";

// The trust floor for telling and fetching in the reference game (docs/deeds.md).
const TRUSTED = 5000;

export interface DeedEncounterInput extends Omit<RegardInput, "personId"> {
  /** Residents eligible to come from elsewhere, excluding those already here. */
  readonly away: ReadonlySet<string>;
  /** A resident met here, if any. The caller still checks Tell range and authorization. */
  readonly listenerId?: string;
  /** People this holder promised to keep quiet about. */
  readonly quiet: ReadonlySet<string>;
}

export interface DeedChoices {
  readonly guard: boolean;
  readonly fetchId?: string;
  readonly words: readonly { readonly kind: "tell" | "warn"; readonly payload: TellPayload }[];
}

function harmedProperty(belief: BeliefRevisedPayload, holderId: string) {
  const kind = belief.proposition.relation;
  return (
    belief.deed?.ownerId === holderId &&
    !belief.deed.allowed &&
    (kind === "forced" || kind === "took" || kind === "broke")
  );
}

/**
 * Propose responses from one snapshot. There is no access to the listener's mind.
 * The caller routes words through ordinary Tell and applies physical checks to guard and fetch.
 */
export function deedChoices(input: DeedEncounterInput): DeedChoices {
  const { holderId, listenerId, deeds, policy } = input;
  const choices = deeds.encounters;
  if (!choices?.length || !relationshipsOn(policy, holderId)) return { guard: false, words: [] };

  const byPerson = new Map<string, BeliefRevisedPayload[]>();
  const beliefs: BeliefRevisedPayload[] = [];
  let guard = false;
  for (const belief of input.beliefs) {
    if (!holdsDeed(belief, holderId)) continue;
    beliefs.push(belief);
    const person = belief.deed?.doer?.personId;
    if (person === undefined) {
      // The owner can know its things were harmed without knowing whom to blame.
      if (harmedProperty(belief, holderId)) guard = true;
      continue;
    }
    const held = byPerson.get(person) ?? [];
    held.push(belief);
    byPerson.set(person, held);
  }
  const directed = new Map<string, RelationshipRevisedPayload[]>();
  for (const edge of input.relationships) {
    if (edge.fromActorId !== holderId) continue;
    const pair = directed.get(edge.toActorId) ?? [];
    pair.push(edge);
    directed.set(edge.toActorId, pair);
  }
  const warnings = new Set<string>();
  let frightened = false;
  let listenerTrust = policy.strangerTrust;
  let friend: string | undefined;
  let strongest = TRUSTED;
  for (const personId of new Set([...byPerson.keys(), ...directed.keys()])) {
    const relationships = directed.get(personId) ?? [];
    const regard = regardFor({
      ...input,
      personId,
      beliefs: byPerson.get(personId) ?? [],
      relationships,
    });
    if (personId === listenerId) listenerTrust = regard.trust;
    // Default trust alone does not make a stranger a friend.
    if (
      personId !== holderId &&
      input.away.has(personId) &&
      relationships.some((edge) => edge.type === "trust") &&
      (regard.trust > strongest ||
        (regard.trust === strongest && (friend === undefined || personId < friend)))
    ) {
      strongest = regard.trust;
      friend = personId;
    }
    if (!regard.wrongs.length) continue;
    if (regard.fear >= deeds.responses.avoidAtFear) frightened = true;
    for (const wrong of regard.wrongs) {
      if (harmedProperty(wrong, holderId)) guard = true;
      if (choices.includes("warn") && regard.distrust >= deeds.responses.refuseAtDistrust)
        warnings.add(wrong.beliefId);
    }
  }
  const fetchId = frightened && choices.includes("fetch") ? friend : undefined;
  const tell = choices.includes("tell") && listenerTrust >= TRUSTED;
  const words: Array<DeedChoices["words"][number]> = [];
  if (listenerId !== undefined && listenerId !== holderId) {
    for (const belief of beliefs.sort((a, b) =>
      a.beliefId < b.beliefId ? -1 : a.beliefId > b.beliefId ? 1 : 0,
    )) {
      const person = belief.deed?.doer?.personId;
      if (person !== undefined && input.quiet.has(person)) continue;
      const warn = warnings.has(belief.beliefId);
      if (warn || tell)
        words.push({ kind: warn ? "warn" : "tell", payload: tellOfDeed(belief, listenerId) });
    }
  }
  return {
    guard: choices.includes("guard") && guard,
    ...(fetchId === undefined ? {} : { fetchId }),
    words,
  };
}
