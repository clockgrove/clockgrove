import {
  type BeliefGuess,
  type BeliefLastEvidence,
  type BeliefProposition,
  type BeliefRevisedPayload,
  type CognitiveEventDraft,
  type CognitiveSource,
  GUESS_PARTS,
  type GuessPart,
  type GuessPremise,
  type GuessRule,
  type GuessTerm,
} from "@clockgrove/contracts";
import { MAX_SCRIPTED_ENTRIES } from "@clockgrove/domain";
import {
  type BeliefHistoryRevision,
  type BeliefPolicy,
  type BeliefScope,
  beliefIdOf,
  beliefRevisionDraft,
  beliefRevisionId,
  believedNow,
  isContradicted,
  lastEvidenceOf,
  learnedSince,
  learningOn,
  propositionOf,
  type RevisingEpisode,
} from "./beliefs.js";

/** The rules `actorId` guesses by: none when it does not learn. */
// package-export
export function guessRulesOf(policy: BeliefPolicy, actorId: string): readonly GuessRule[] {
  if (policy.guesses === undefined || !learningOn(policy, actorId)) return [];
  return policy.guesses.filter(({ actorIds }) => actorIds.includes(actorId));
}

/** Each part of a belief its holder knows, with how sure it is of that part. */
type KnownParts = Readonly<Partial<Record<GuessPart, readonly [id: string, confidence: number]>>>;

/** A belief a rule can reason from. */
interface Ground {
  readonly belief: BeliefRevisedPayload;
  readonly parts: KnownParts;
}

/** What a rule concludes from some grounds. */
interface Conclusion {
  readonly beliefId: string;
  readonly proposition: BeliefProposition;
  readonly confidence: number;
  readonly ruleId: string;
  readonly from: readonly BeliefRevisedPayload[];
}

/** Only some of a thing taken says nothing of the thing, so such a deed names no thing here. */
function knownParts({ proposition, deed, confidence }: BeliefRevisedPayload): KnownParts {
  if (deed === undefined)
    return {
      subjectId: [proposition.subject, confidence],
      ...(proposition.relation === "is-at" ? { placeId: [proposition.object, confidence] } : {}),
    };
  const { doer, details, part } = deed;
  const known: Partial<Record<GuessPart, readonly [string, number]>> = {};
  if (doer?.personId !== undefined) known.doerId = [doer.personId, doer.confidence];
  for (const fact of ["thingId", "ownerId", "placeId"] as const) {
    const value = deed[fact];
    if (value === undefined || (fact === "thingId" && part === true)) continue;
    known[fact] = [value, details?.[fact]?.confidence ?? confidence];
  }
  return known;
}

const evidenceOrder = (belief: BeliefRevisedPayload): BeliefLastEvidence =>
  lastEvidenceOf([belief]) ?? {
    simulationTime: belief.simulationTime,
    revision: 0,
    epistemic: "inferred",
  };

/** Whether `left` rests on later evidence than `right`. */
function learnedLater(left: BeliefRevisedPayload, right: BeliefRevisedPayload): boolean {
  const [a, b] = [evidenceOrder(left), evidenceOrder(right)];
  return a.simulationTime !== b.simulationTime
    ? a.simulationTime > b.simulationTime
    : a.revision > b.revision;
}

/** Newest learned first, then by belief ID, so that the same beliefs always read in one order. */
function newestFirst(left: BeliefRevisedPayload, right: BeliefRevisedPayload): number {
  if (learnedLater(left, right)) return -1;
  return learnedLater(right, left) || left.beliefId > right.beliefId ? 1 : -1;
}

type Names = ReadonlyMap<string, string>;

/** `names` with what `term` binds when it can stand for `id`, else undefined. */
function bind(term: GuessTerm, id: string, names: Names): Names | undefined {
  if (typeof term === "string") return term === id ? names : undefined;
  const bound = names.get(term.any);
  if (bound !== undefined) return bound === id ? names : undefined;
  return new Map(names).set(term.any, id);
}

/** How `ground` meets `premise` under `names`, and how sure its holder is of the parts it names. */
function meets(
  premise: GuessPremise,
  { belief, parts }: Ground,
  names: Names,
): { readonly names: Names; readonly confidence: number } | undefined {
  if (belief.proposition.relation !== premise.relation) return undefined;
  let bound: Names = names;
  let { confidence } = belief;
  for (const part of GUESS_PARTS) {
    const term = premise[part];
    if (term === undefined) continue;
    const known = parts[part];
    const next = known && bind(term, known[0], bound);
    if (known === undefined || next === undefined) return undefined;
    bound = next;
    confidence = Math.min(confidence, known[1]);
  }
  return { names: bound, confidence };
}

const strongerFirst = (left: Conclusion, right: Conclusion): number => {
  if (left.confidence !== right.confidence) return right.confidence - left.confidence;
  const key = ({ ruleId, from }: Conclusion) =>
    JSON.stringify([ruleId, from.map(({ beliefId }) => beliefId)]);
  return key(left) < key(right) ? -1 : 1;
};

/** The strongest conclusion for each proposition `rules` reach from `grounds`, newest ground first. */
function conclude(
  rules: readonly GuessRule[],
  grounds: readonly Ground[],
  ownerActorId: string,
  policy: BeliefPolicy,
  worldId: string,
): Map<string, Conclusion> {
  const best = new Map<string, Conclusion>();
  for (const rule of rules) {
    // The decision's own bound on what an actor weighs at once also bounds the pairings here.
    const fitting = rule.when.map((premise) =>
      grounds
        .filter((ground) => meets(premise, ground, new Map()) !== undefined)
        .slice(0, MAX_SCRIPTED_ENTRIES),
    );
    const join = (names: Names, sure: number, from: readonly BeliefRevisedPayload[]): void => {
      const premise = rule.when[from.length];
      if (premise !== undefined) {
        for (const ground of fitting[from.length]!) {
          const met = meets(premise, ground, names);
          if (met !== undefined)
            join(met.names, Math.min(sure, met.confidence), [...from, ground.belief]);
        }
        return;
      }
      const idOf = (term: GuessTerm) => (typeof term === "string" ? term : names.get(term.any)!);
      const { relation, subjectId, placeId } = rule.conclude;
      const subject = idOf(subjectId);
      const place = placeId === undefined ? undefined : idOf(placeId);
      // It knows where it is and what is on it, and nothing is inside itself.
      if (place !== undefined && [ownerActorId, place].includes(subject)) return;
      if (place === ownerActorId) return;
      const proposition = propositionOf(
        { subject, relation, ...(place === undefined ? {} : { placeId: place }) },
        ownerActorId,
      );
      const made: Conclusion = {
        beliefId: beliefIdOf(worldId, ownerActorId, proposition),
        proposition,
        // Always less than its least certain ground, and than what one sighting gives.
        confidence: Math.min(
          Math.floor((sure * rule.confidence) / 10000),
          policy.initialConfidence - 1,
        ),
        ruleId: rule.id,
        from: [...new Set(from)],
      };
      if (made.confidence < 1 || made.from.some(({ beliefId }) => beliefId === made.beliefId))
        return;
      const other = best.get(made.beliefId);
      if (other === undefined || strongerFirst(made, other) < 0) best.set(made.beliefId, made);
    };
    join(new Map(), 10000, []);
  }
  return best;
}

/**
 * What `ownerActorId` guesses, once an episode has revised its beliefs, by the pack's rules and with
 * no model call: a revision for each new guess, for each held one whose rule, grounds or certainty
 * changed, and for each whose grounds no longer hold (`superseded`). `latest` is the latest revision
 * of every belief the character holds, and nothing else is read: not the world, nor anyone else's
 * beliefs. Pure.
 */
export function reviseGuesses(
  latest: readonly BeliefHistoryRevision[],
  episode: RevisingEpisode,
  ownerActorId: string,
  policy: BeliefPolicy,
  scope: BeliefScope,
): readonly CognitiveEventDraft[] {
  const rules = guessRulesOf(policy, ownerActorId);
  if (rules.length === 0) return [];
  const heads = new Map(latest.map((head) => [head.payload.beliefId, head]));
  const held = believedNow(
    latest.map(({ payload }) => payload),
    policy,
  );
  // A guess is no ground for another, so rules never feed themselves.
  const grounds = held
    .filter(({ guess }) => guess === undefined)
    .sort(newestFirst)
    .map((belief): Ground => ({ belief, parts: knownParts(belief) }));
  const seenAt = new Map(
    held.flatMap((belief) =>
      belief.proposition.relation === "is-at" && lastEvidenceOf([belief])?.epistemic === "direct"
        ? [[belief.proposition.subject, belief.proposition.object]]
        : [],
    ),
  );
  /** It has seen the thing somewhere else, which no guess gainsays. */
  const gainsaid = ({ proposition: { relation, subject, object } }: Conclusion) =>
    relation === "is-at" && seenAt.has(subject) && seenAt.get(subject) !== object;
  const reached = conclude(rules, grounds, ownerActorId, policy, scope.worldId);
  const drafts: CognitiveEventDraft[] = [];
  const revise = (
    { proposition, ruleId, from }: Omit<Conclusion, "beliefId" | "confidence">,
    confidence: number,
    guess: BeliefGuess = {
      source: "guessed",
      ruleId,
      from: from.map(({ beliefId, revision }) => ({ beliefId, revision })),
    },
  ): void => {
    const last = heads.get(beliefIdOf(scope.worldId, ownerActorId, proposition));
    const cite = ({ timelineId, payload }: BeliefHistoryRevision): CognitiveSource => ({
      kind: "event",
      id: beliefRevisionId(payload.beliefId, timelineId, payload.revision),
      revision: payload.revision,
    });
    drafts.push(
      beliefRevisionDraft(
        last,
        episode,
        ownerActorId,
        {
          proposition,
          guess,
          // A guess given up rests on the one before it, which cites what it came from.
          grounds:
            confidence === 0
              ? [cite(last!)]
              : from.map(({ beliefId }) => cite(heads.get(beliefId)!)),
          confidence,
          status: confidence === 0 ? "superseded" : "active",
          evidence: confidence === 0 ? "contradicts" : "supports",
        },
        policy,
        scope,
      ),
    );
  };

  const guesses = latest
    .map(({ payload }) => payload)
    .filter(
      (belief) =>
        belief.guess !== undefined && !isContradicted(belief) && belief.status !== "superseded",
    )
    .sort((left, right) => (left.beliefId < right.beliefId ? -1 : 1));
  let standing = 0;
  for (const belief of guesses) {
    const guess = belief.guess!;
    // Its own grounds uphold it however many newer ones there are.
    const own = conclude(
      rules.filter(({ id }) => id === guess.ruleId),
      grounds.filter((ground) =>
        guess.from.some(({ beliefId }) => beliefId === ground.belief.beliefId),
      ),
      ownerActorId,
      policy,
      scope.worldId,
    ).get(belief.beliefId);
    const [now] = [own, reached.get(belief.beliefId)]
      .filter((one) => one !== undefined)
      .sort(strongerFirst);
    if (now === undefined || gainsaid(now)) {
      revise({ proposition: belief.proposition, ruleId: guess.ruleId, from: [] }, 0, guess);
      continue;
    }
    standing += 1;
    const sameGrounds =
      now.ruleId === guess.ruleId &&
      now.from.map(({ beliefId }) => beliefId).join() ===
        guess.from.map(({ beliefId }) => beliefId).join();
    // Maintenance fades a guess; only news of its grounds makes it surer again.
    const news =
      belief.consolidationId === undefined ||
      now.from.some((ground) => learnedLater(ground, belief));
    if (!sameGrounds || (news && now.confidence !== belief.confidence)) revise(now, now.confidence);
  }
  const fresh = [...reached.values()]
    .filter((made) => {
      if (gainsaid(made)) return false;
      const last = heads.get(made.beliefId)?.payload;
      if (last === undefined) return true;
      if (last.guess !== undefined) return last.status === "superseded" || isContradicted(last);
      // It looked and the thing was not there: only what was done since could have moved it.
      return (
        made.proposition.relation === "is-at" &&
        isContradicted(last) &&
        made.from.some((ground) => ground.deed !== undefined && !learnedSince(last, ground))
      );
    })
    .sort(
      (left, right) =>
        right.confidence - left.confidence || (left.beliefId < right.beliefId ? -1 : 1),
    );
  // No decision weighs more than this of what an actor believes, so no more guesses are held.
  for (const made of fresh.slice(0, Math.max(0, MAX_SCRIPTED_ENTRIES - standing)))
    revise(made, made.confidence);
  return drafts;
}
