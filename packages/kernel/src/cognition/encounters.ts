// package-export: *

import type {
  BeliefRevisedPayload,
  ObjectId,
  RelationshipRevisedPayload,
} from "@clockgrove/contracts";
import { findEntity, isCharacter, type WarnedOf, type WorldState } from "@clockgrove/domain";
import { capital } from "../visitor/loads.js";
import type { TellPayload } from "../world/input.js";
import { tellOfDeed } from "./deeds.js";
import { follows, holdsDeed, type RegardInput, regardFor } from "./regard.js";
import { DEFAULT_RELATIONSHIP_POLICY, relationshipsOn, startingTrust } from "./relationships.js";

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
  readonly canTell?: boolean;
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

/** The command fixes who remembers a wrong. Sight and possession are checked at each taking. */
export function guardingOwners(
  beliefs: readonly BeliefRevisedPayload[] | undefined,
  policy = DEFAULT_RELATIONSHIP_POLICY,
): ReadonlySet<string> {
  const owners = new Set<string>();
  for (const belief of beliefs ?? []) {
    const id = belief.provenance.ownerActorId;
    if (relationshipsOn(policy, id) && holdsDeed(belief, id) && harmedProperty(belief, id))
      owners.add(id);
  }
  return owners;
}

/**
 * Propose responses from one snapshot. There is no access to the listener's mind.
 * The caller routes words through ordinary Tell and applies physical checks to guard and fetch.
 */
export function deedChoices(input: DeedEncounterInput): DeedChoices {
  const { guard, words, respondents, canTell } = encounterResponses(input);
  const fetchId = respondents?.[0];
  return { guard, words, ...(canTell && { canTell }), ...(fetchId && { fetchId }) };
}

type Responses = Pick<DeedChoices, "guard" | "words" | "canTell"> & {
  /** Absent when no help is needed. An empty list means nobody can answer. */
  readonly respondents?: readonly string[];
};

/** Trust is the respondent’s, never disclosed to the caller. */
function willing(
  input: DeedEncounterInput,
  incoming: RelationshipRevisedPayload[],
  accounts: BeliefRevisedPayload[],
) {
  const candidates = new Map<string, RelationshipRevisedPayload | undefined>(
    incoming.map((edge) => [edge.fromActorId, edge]),
  );
  for (const id of input.away)
    if (input.policy.initialTrust?.get(id)?.has(input.holderId) && !candidates.has(id))
      candidates.set(id, undefined);
  if (!candidates.size) return [];
  const beliefs = Map.groupBy(accounts, (b) => b.provenance.ownerActorId);
  const ranked = Array.from(candidates, ([holderId, edge]) => {
    const { trust } = regardFor({
      ...input,
      holderId,
      personId: input.holderId,
      relationships: edge ? [edge] : [],
      beliefs: beliefs.get(holderId) ?? [],
    });
    return { holderId, trust };
  });
  return ranked
    .filter((r) => r.trust >= TRUSTED)
    .sort(
      (a, b) =>
        b.trust - a.trust || (a.holderId < b.holderId ? -1 : a.holderId > b.holderId ? 1 : 0),
    )
    .map((r) => r.holderId);
}

export function encounterResponses(input: DeedEncounterInput, answeredAt?: bigint): Responses {
  const { holderId, listenerId, deeds, policy } = input;
  const choices = deeds.encounters;
  if (!choices?.length || !relationshipsOn(policy, holderId)) return { guard: false, words: [] };

  const byPerson = new Map<string, BeliefRevisedPayload[]>();
  const beliefs: BeliefRevisedPayload[] = [];
  const accounts: BeliefRevisedPayload[] = [];
  let guard = false;
  let hasPlan = false;
  for (const belief of input.beliefs) {
    if (belief.plan && belief.provenance.ownerActorId === holderId) hasPlan = true;
    if (!holdsDeed(belief, holderId)) {
      const owner = belief.provenance.ownerActorId;
      if (input.away.has(owner) && holdsDeed(belief, owner)) accounts.push(belief);
      continue;
    }
    // Forgiving a person does not change what happened to the holder's property.
    if (harmedProperty(belief, holderId)) guard = true;
    beliefs.push(belief);
    const person = belief.deed?.doer?.personId;
    if (person === undefined) continue;
    const held = byPerson.get(person) ?? [];
    held.push(belief);
    byPerson.set(person, held);
  }
  const directed = new Map<string, RelationshipRevisedPayload[]>();
  const incoming: RelationshipRevisedPayload[] = [];
  for (const edge of input.relationships) {
    if (
      edge.toActorId === holderId &&
      edge.fromActorId !== holderId &&
      edge.type === "trust" &&
      input.away.has(edge.fromActorId) &&
      relationshipsOn(policy, edge.fromActorId)
    )
      incoming.push(edge);

    if (edge.fromActorId !== holderId) continue;
    const pair = directed.get(edge.toActorId) ?? [];
    pair.push(edge);
    directed.set(edge.toActorId, pair);
  }
  const warnings = new Set<string>();
  let frightened = false;
  let listenerTrust = startingTrust(policy, holderId, listenerId ?? "");
  for (const personId of new Set([...byPerson.keys(), ...directed.keys()])) {
    const relationships = directed.get(personId) ?? [];
    const regard = regardFor({
      ...input,
      personId,
      beliefs: byPerson.get(personId) ?? [],
      relationships,
    });
    if (personId === listenerId) listenerTrust = regard.trust;
    if (!regard.wrongs.length) continue;
    if (
      regard.fear >= deeds.responses.avoidAtFear &&
      (answeredAt === undefined ||
        regard.wrongs.some(
          ({ deed }) => deed?.atRevision === undefined || BigInt(deed.atRevision) <= answeredAt,
        ))
    )
      frightened = true;
    if (choices.includes("warn") && regard.distrust >= deeds.responses.refuseAtDistrust)
      for (const wrong of regard.wrongs) warnings.add(wrong.beliefId);
  }
  const fetch = frightened && choices.includes("fetch");

  const tell = choices.includes("tell") && listenerTrust >= TRUSTED;
  const words: Array<DeedChoices["words"][number]> = [];
  if ((tell || warnings.size > 0) && listenerId !== undefined && listenerId !== holderId) {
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
    ...(hasPlan &&
      tell &&
      listenerId !== undefined &&
      listenerId !== holderId && { canTell: true }),
    guard: choices.includes("guard") && guard,
    ...(fetch && { respondents: willing(input, incoming, accounts) }),
    words,
  };
}

/** The oldest wrong by a player other than the listener that the holder has not yet warned the room of. */
export function dueWarning(
  input: DeedEncounterInput & { readonly beliefs: readonly BeliefRevisedPayload[] },
  warned: readonly WarnedOf[] | undefined,
  isPlayer: (personId: string) => boolean,
) {
  let due: { belief: BeliefRevisedPayload; warned: WarnedOf } | undefined;
  for (const { kind, payload } of deedChoices(input).words) {
    const { at, atRevision, doer } = payload.deed ?? {};
    const personaId = doer?.personId;
    if (kind !== "warn" || at === undefined || !personaId || !isPlayer(personaId)) continue;
    if (personaId === input.listenerId) continue;
    const wrong = { personaId, at, ...(atRevision !== undefined && { atRevision }) };
    const last = warned?.find((one) => one.personaId === personaId);
    if ((last && !follows(wrong, last)) || (due && !follows(due.warned, wrong))) continue;
    const belief = input.beliefs.find(
      (one) => one.proposition.subject === payload.subjectId && holdsDeed(one, input.holderId),
    );
    if (belief) due = { belief, warned: wrong };
  }
  return due;
}

/** What the holder says aloud of a wrong, no surer than how it came to know who did it. */
export function warningWords(
  { deed, proposition }: BeliefRevisedPayload,
  who: string,
  nameOf: (id: string) => string,
): string {
  const { thingId, part, ownerId, doer } = deed!;
  const what = `${part ? "some of " : ""}${thingId ? nameOf(thingId) : "something"}`;
  const whom =
    ownerId === proposition.object ? "me" : ownerId === undefined ? "someone" : nameOf(ownerId);
  const kind = proposition.relation;
  const did =
    kind === "forced"
      ? `forced ${what} open`
      : kind === "shoved"
        ? `shoved ${whom}`
        : kind === "gave"
          ? `gave away ${what}`
          : `${kind} ${what}`;
  const said = `${who} ${did}`;
  return `${doer?.source === "told" ? `I was told that ${said}` : capital(said)}. Watch them.`;
}

/** An arrival is physical history. Whether the caller still needs help depends on current evidence. */
export function attendingCalls(
  state: WorldState,
  actors: readonly string[],
  evidence: Omit<RegardInput, "personId" | "holderId" | "at">,
) {
  const attending = new Set<ObjectId>();
  const answered = actors
    .map((id) => findEntity(state.entities, id))
    .filter(isCharacter)
    .filter((actor) => actor.answeredCall);
  if (!answered.length) return attending;
  const beliefs = Map.groupBy(evidence.beliefs, (b) => b.provenance.ownerActorId);
  const ties = Map.groupBy(evidence.relationships, (edge) => edge.fromActorId);
  for (const actor of answered) {
    const { callerId: holderId, revision } = actor.answeredCall!;
    const caller = findEntity(state.entities, holderId);
    if (!isCharacter(caller) || caller.spaceId !== actor.spaceId) continue;
    const { respondents } = encounterResponses(
      {
        ...evidence,
        holderId,
        at: Number(state.simulationTime),
        away: new Set(),
        quiet: new Set(),
        beliefs: beliefs.get(holderId) ?? [],
        relationships: ties.get(holderId) ?? [],
      },
      revision,
    );
    if (respondents) attending.add(actor.objectId);
  }
  return attending;
}
