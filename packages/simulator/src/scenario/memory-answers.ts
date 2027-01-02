/// <reference path="./snowball-stemmers.d.ts" />
import {
  ACTOR_MEMORY_CANDIDATE_LIMIT,
  type ActorDisclosure,
  type BeliefGround,
  type BeliefRevisedPayload,
  beliefHow,
  beliefWords,
  type DisclosureMemoryKind,
  type EpisodeRecordedPayload,
  episodeWords,
  guessGround,
  guestLabel,
  howKnownAnswer,
  type KnownFrom,
  knownWords,
  MEMORY_WITHHOLDING_NOTICE,
  memoryClaim,
  memorySearchText,
  ownsUpTo,
  type PerceptionDescriptionPolicy,
  type PerceptionRecordedPayload,
  perceivedHow,
  type RelationshipRevisedPayload,
  type ReplySource,
  recalledBeliefText,
  scriptedMemoryAnswer,
  withholdingRule,
} from "@clockgrove/contracts";
import type { Regard, RegardResponse } from "@clockgrove/kernel";
import { newStemmer } from "snowball-stemmers";
import type { ScenarioAnswer, ScenarioMemoryCitation } from "./bundle.js";
import type { AskStep } from "./document.js";
import { compareText } from "./support.js";

/** What a character says first to someone it holds a deed against. */
const MET_WITH: Readonly<Record<Exclude<RegardResponse, "welcome">, (from: string) => string>> = {
  question: (from) => `First tell me about this, ${from}.`,
  refuse: (from) => `I will not help you, ${from}.`,
  avoid: (from) => `Stay away from me, ${from}.`,
};

/**
 * How the asked actors know each thing they remember, read as it is recorded: an episode from the
 * perception it formed from, and a belief from the evidence of its newest revision, which upkeep's
 * own revisions are not (`docs/protocols/answer-grounding.md`).
 */
export class RecordedSources {
  readonly #perceptions = new Map<string, PerceptionRecordedPayload>();
  readonly #grounds = new Map<string, BeliefGround>();
  /** The revisions evidence made of each belief, oldest first. */
  readonly #beliefs = new Map<string, BeliefRevisedPayload[]>();

  readonly names: ReadonlyMap<string, string>;
  constructor(
    readonly actors: ReadonlySet<string>,
    policy?: PerceptionDescriptionPolicy,
  ) {
    this.names = new Map(
      [...(policy?.entities ?? []), ...(policy?.spaces ?? [])]
        .filter((item) => !("group" in item || "discoverBy" in item))
        .map(({ id, name }) => [id, name]),
    );
  }

  episodeText(id: string) {
    const ground = this.#grounds.get(id);
    if (!ground || ground.perception?.detailLevel === "reduced")
      return "I could not make out the details";
    const { sourceEventType, participants, place } = ground.episode;
    return episodeWords(
      sourceEventType,
      { participants, spaceId: place.spaceId },
      (id) => this.names.get(id) ?? guestLabel(id) ?? id,
    );
  }

  perceived(perception: PerceptionRecordedPayload): void {
    if (this.actors.has(perception.provenance.ownerActorId))
      this.#perceptions.set(perception.perceptionId, perception);
  }

  remembered(episode: EpisodeRecordedPayload): void {
    if (!this.actors.has(episode.provenance.ownerActorId)) return;
    const perception = this.#perceptions.get(episode.perceptionIds[0] ?? "");
    this.#grounds.set(episode.episodeId, { episode, ...(perception && { perception }) });
  }

  believed(belief: BeliefRevisedPayload): void {
    const { ownerActorId, acquisition } = belief.provenance;
    if (!this.actors.has(ownerActorId) || acquisition === "consolidation") return;
    const revisions = this.#beliefs.get(belief.beliefId);
    if (revisions === undefined) this.#beliefs.set(belief.beliefId, [belief]);
    else revisions.push(belief);
  }

  /** How it knows a belief, less the grounds of a guess that its disclosure policy withholds. */
  #beliefHow(id: string, revision: number, disclosure?: ActorDisclosure): KnownFrom | undefined {
    const belief = this.#evidence(id, revision);
    if (belief === undefined) return undefined;
    const nameOf = (id: string) => this.names.get(id) ?? guestLabel(id) ?? id;
    const from = (belief.guess?.from ?? []).flatMap((named) => {
      const ground = this.#evidence(named.beliefId, named.revision);
      return ground === undefined ||
        (disclosure !== undefined &&
          withholdingRule(disclosure, "belief", memorySearchText("belief", ground)) !== undefined)
        ? []
        : [
            guessGround(
              ground,
              beliefHow(ground, this.#grounds.get(ground.episodeId), [], nameOf),
              nameOf,
            ),
          ];
    });
    return beliefHow(belief, this.#grounds.get(belief.episodeId), from, nameOf);
  }

  /** The newest revision that evidence made of a belief, up to `revision`. */
  #evidence(id: string, revision: number): BeliefRevisedPayload | undefined {
    return this.#beliefs.get(id)?.findLast((belief) => belief.revision <= revision);
  }

  /** The perceptions of one kernel call have formed whatever they form. */
  settled(): void {
    this.#perceptions.clear();
  }

  of(
    { kind, id, revision }: ScenarioMemoryCitation,
    disclosure?: ActorDisclosure,
  ): KnownFrom | undefined {
    if (kind === "belief") return this.#beliefHow(id, revision, disclosure);
    const ground = this.#grounds.get(id);
    const how =
      ground?.perception &&
      perceivedHow({
        ownerId: ground.episode.provenance.ownerActorId,
        sourceEventType: ground.episode.sourceEventType,
        perception: ground.perception,
      });
    return how && { how };
  }
}

/** The answer to "How do you know?": the sources of what the actor last told whoever asks. */
export function howKnownScenarioAnswer(
  step: AskStep,
  said: readonly ReplySource[],
): ScenarioAnswer {
  return {
    mode: "cognitive",
    step: step.key,
    actor: step.actor,
    question: step.question,
    answer: howKnownAnswer(said),
    cited: said.flatMap(({ record: { kind, id, revision } }) =>
      kind === "belief" || kind === "episode" ? [{ kind, id, revision }] : [],
    ),
    withheld: [],
    sources: said,
  };
}

interface Candidate extends ScenarioMemoryCitation {
  readonly belief?: BeliefRevisedPayload;
  readonly text: string;
  readonly score: number;
  readonly relationship: number;
}

/** The scenario fixture's stable lexical order. Runtime retrieval uses PostgreSQL text search. */
function lexemes(text: string): ReadonlySet<string> {
  return new Set(text.toLowerCase().match(/[a-z0-9]{3,}/gu) ?? []);
}

/*
 * PostgreSQL 18 tsearch_data/english.stop, used by pg_catalog.english in
 * db/schema/08_cognition.sql before Snowball stemming.
 * Portions Copyright (c) 1996-2026, PostgreSQL Global Development Group
 * Portions Copyright (c) 1994, The Regents of the University of California
 *
 * Permission to use, copy, modify, and distribute this software and its documentation for any
 * purpose, without fee, and without a written agreement is hereby granted, provided that the
 * above copyright notice and this paragraph and the following two paragraphs appear in all copies.
 *
 * IN NO EVENT SHALL THE UNIVERSITY OF CALIFORNIA BE LIABLE TO ANY PARTY FOR DIRECT, INDIRECT,
 * SPECIAL, INCIDENTAL, OR CONSEQUENTIAL DAMAGES, INCLUDING LOST PROFITS, ARISING OUT OF THE USE
 * OF THIS SOFTWARE AND ITS DOCUMENTATION, EVEN IF THE UNIVERSITY OF CALIFORNIA HAS BEEN ADVISED
 * OF THE POSSIBILITY OF SUCH DAMAGE.
 *
 * THE UNIVERSITY OF CALIFORNIA SPECIFICALLY DISCLAIMS ANY WARRANTIES, INCLUDING, BUT NOT LIMITED
 * TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE. THE SOFTWARE
 * PROVIDED HEREUNDER IS ON AN "AS IS" BASIS, AND THE UNIVERSITY OF CALIFORNIA HAS NO OBLIGATIONS TO
 * PROVIDE MAINTENANCE, SUPPORT, UPDATES, ENHANCEMENTS, OR MODIFICATIONS.
 */
const englishStopWords = new Set(
  `i me my myself we our ours ourselves you your yours yourself yourselves he him
his himself she her hers herself it its itself they them their theirs themselves what
which who whom this that these those am is are was were be been being
have has had having do does did doing a an the and but if or
because as until while of at by for with about against between into through during
before after above below to from up down in out on off over under again
further then once here there when where why how all any both each few more
most other some such no nor not only own same so than too very s
t can will just don should now`.split(/\s+/u),
);
const englishStemmer = newStemmer("english");

function asciiDigitAt(word: string, index: number): boolean {
  const code = word.charCodeAt(index);
  return code >= 48 && code <= 57;
}

/** Simple (one-to-one) lowercase mapping, as PostgreSQL's builtin C.UTF-8 provider lowercases. */
function simpleLowercase(word: string): string {
  // Per character, so no context rule (final sigma) applies; U+0130 is the one character whose
  // full lowercase mapping is longer than its simple one.
  return Array.from(word, (character) =>
    character === "\u0130" ? "i" : character.toLowerCase(),
  ).join("");
}

/**
 * The lexemes `clockgrove.cognitive_search_vector` gives `text` in a database with the engine's
 * locale, builtin C.UTF-8 (docs/runbooks/database.md#text-search-locale). Word characters are the
 * Unicode Alphabetic characters and the ASCII digits; every other character, other digits and
 * number forms such as `²` or `½` included, separates words.
 */
export function runtimeLexemes(text: string): string[] {
  const words: string[] = [];
  // Runtime SQL replaces punctuation before PostgreSQL recognizes scientific prefixes.
  for (const token of (text.match(/[\p{Alphabetic}0-9]+/gu) ?? []).map(simpleLowercase)) {
    let start = 0;
    while (start < token.length) {
      let end = start;
      while (asciiDigitAt(token, end)) end += 1;
      if (end === start || token[end] !== "e" || !asciiDigitAt(token, end + 1)) {
        words.push(token.slice(start));
        break;
      }
      end += 1;
      while (asciiDigitAt(token, end)) end += 1;
      words.push(token.slice(start, end));
      start = end;
    }
  }
  return (
    words
      .filter((word) => !englishStopWords.has(word))
      // PostgreSQL routes numword/number tokens through simple, not english_stem.
      .map((word) => (/[0-9]/u.test(word) ? word : englishStemmer.stem(word)))
  );
}

function rank(left: Candidate, right: Candidate): number {
  return (
    right.score - left.score ||
    right.relationship - left.relationship ||
    compareText(left.kind, right.kind) ||
    compareText(left.id, right.id)
  );
}

function keepCandidate(candidates: Candidate[], candidate: Candidate): void {
  candidates.push(candidate);
  candidates.sort(rank);
  if (candidates.length > ACTOR_MEMORY_CANDIDATE_LIMIT) candidates.pop();
}

export class MemoryQuestion {
  readonly #words: ReadonlySet<string>;
  readonly #episodes: Candidate[] = [];

  constructor(
    readonly step: AskStep,
    readonly matching: "fixture" | "runtime" = "fixture",
    readonly relationships: readonly RelationshipRevisedPayload[] = [],
  ) {
    this.#words = this.words(step.question);
  }

  private words(text: string): ReadonlySet<string> {
    return this.matching === "runtime" ? new Set(runtimeLexemes(text)) : lexemes(text);
  }

  private candidate(
    kind: DisclosureMemoryKind,
    id: string,
    revision: number,
    text: string,
    subjects: readonly string[],
  ) {
    let score = 0;
    if (this.matching === "runtime") {
      const frequencies = new Map<string, number>();
      for (const word of runtimeLexemes(text))
        frequencies.set(word, (frequencies.get(word) ?? 0) + 1);
      // actor_memory_query is OR; PostgreSQL's default ts_rank uses unweighted D positions,
      // inverse-square frequency, and the number of distinct query lexemes (normalization 0).
      for (const word of this.#words) {
        let frequencyScore = 0;
        // A PostgreSQL tsvector retains at most 256 positions per lexeme.
        const count = Math.min(frequencies.get(word) ?? 0, 256);
        for (let occurrence = 1; occurrence <= count; occurrence += 1)
          frequencyScore = Math.fround(
            frequencyScore + Math.fround(Math.fround(0.1) / (occurrence * occurrence)),
          );
        const weighted = Math.fround(
          Math.fround(Math.fround(0.1) + frequencyScore) - Math.fround(0.1),
        );
        score = Math.fround(score + weighted / 1.64493406685);
      }
      score = Math.round(Math.fround(Math.fround(score / this.#words.size) * 1000000)) || 0;
    } else {
      for (const word of this.words(text)) if (this.#words.has(word)) score += 1;
    }
    const closeness = new Map<string, number>();
    if (this.matching === "runtime")
      for (const edge of this.relationships) {
        if (
          edge.fromActorId !== this.step.actor ||
          edge.toActorId === this.step.actor ||
          !subjects.includes(edge.toActorId) ||
          (edge.type !== "familiarity" && edge.type !== "affection")
        )
          continue;
        closeness.set(edge.toActorId, (closeness.get(edge.toActorId) ?? 0) + edge.magnitude);
      }
    const relationship = Math.max(0, ...closeness.values());
    return score === 0 ? undefined : { kind, id, revision, text, score, relationship };
  }

  /** Keep only the best candidates per pending question, even in a summarised run. */
  consider(episode: EpisodeRecordedPayload): void {
    const candidate = this.candidate(
      "episode",
      episode.episodeId,
      1,
      memorySearchText("episode", episode),
      episode.participants,
    );
    if (candidate === undefined) return;
    keepCandidate(this.#episodes, candidate);
  }

  replaceEpisodes(episodes: readonly EpisodeRecordedPayload[]): void {
    this.#episodes.length = 0;
    for (const episode of episodes) {
      if (episode.provenance.epistemic === "direct") this.consider(episode);
    }
  }

  answer(
    beliefs: Iterable<BeliefRevisedPayload>,
    recorded: RecordedSources,
    disclosure?: ActorDisclosure,
    context?: { readonly communicationStyle?: string | undefined },
    regard?: Regard,
  ): ScenarioAnswer {
    const candidates = [...this.#episodes];
    for (const belief of beliefs) {
      if (belief.provenance.ownerActorId !== this.step.actor) continue;
      const candidate = this.candidate(
        "belief",
        belief.beliefId,
        belief.revision,
        memorySearchText("belief", belief),
        [belief.proposition.subject],
      );
      if (candidate !== undefined) keepCandidate(candidates, { ...candidate, belief });
    }
    // Direct Talk has no stored documents or transcript. Runtime history includes the current
    // input, unless session retrieval is disabled. Mirror cognition.ts memoryDecisions defaults
    // (context-assembly.md): 4096 tokens, UTF-8 bytes / 4, and a quarter reserved for history.
    const tokens = (text: string) => Math.ceil(new TextEncoder().encode(text).length / 4);
    let remaining = Number.POSITIVE_INFINITY;
    if (context !== undefined) {
      const budget = 4096;
      let used = tokens(this.step.question);
      if (context.communicationStyle !== undefined) {
        const personality = tokens(`Communication style: ${context.communicationStyle}`);
        if (used + personality <= budget) used += personality;
      }
      const history =
        disclosure?.retrievalScopes === undefined || disclosure.retrievalScopes.includes("session");
      remaining = budget - (history ? Math.floor(budget * 0.25) : 0) - used;
    }
    const nameOf = (id: string) => (id === this.step.from ? "you" : (recorded.names.get(id) ?? id));
    const sourceOf = (claim: string, record: ScenarioMemoryCitation): ReplySource | undefined => {
      const known = recorded.of(record, disclosure);
      if (!known) return;
      const speak = (text: string) =>
        this.matching === "runtime"
          ? memoryClaim(text, this.step.actor, this.step.from ?? "")
          : text;
      const spoken = speak(claim);
      if (!spoken) return;
      return {
        claim: spoken,
        words: speak(knownWords(known, nameOf)) ?? "I can’t say how",
        ...known,
        record,
      };
    };
    const sources: ReplySource[] = [];
    const cited: ScenarioMemoryCitation[] = [];
    const withheld: (ScenarioMemoryCitation & { readonly policyRule: string })[] = [];
    for (const { kind, id, revision, text, belief } of candidates) {
      const policyRule =
        disclosure === undefined ? undefined : withholdingRule(disclosure, kind, text);
      if (policyRule === undefined) {
        const claim = belief
          ? recalledBeliefText(belief, recorded.names)
          : recorded.episodeText(id);
        const cost = tokens(claim);
        if (cost > remaining) continue;
        remaining -= cost;
        const source = sourceOf(claim, { kind, id, revision });
        // It says nothing its records do not say how it knows.
        if (source === undefined) continue;
        sources.push(source);
        cited.push({ kind, id, revision });
      } else withheld.push({ kind, id, revision, policyRule });
    }
    const answer = scriptedMemoryAnswer(
      sources,
      withheld.filter(({ policyRule }) => ownsUpTo(policyRule)).length,
    );
    const base = {
      mode: "cognitive",
      step: this.step.key,
      actor: this.step.actor,
      question: this.step.question,
    } as const;
    const { from } = this.step;
    if (regard === undefined || from === undefined || regard.response === "welcome")
      return { ...base, answer, cited, withheld, ...(sources.length > 0 && { sources }) };
    // It says what it holds against them, less what its disclosure keeps back. Only one who still
    // means to talk goes on to answer.
    const reasons: ScenarioMemoryCitation[] = [];
    const kept: (ScenarioMemoryCitation & { readonly policyRule: string })[] = [];
    const said: ReplySource[] = [];
    for (const wrong of regard.wrongs) {
      const cite = { kind: "belief", id: wrong.beliefId, revision: wrong.revision } as const;
      const policyRule =
        disclosure && withholdingRule(disclosure, "belief", memorySearchText("belief", wrong));
      if (policyRule === undefined) {
        const source = sourceOf(
          beliefWords(wrong, (id) => recorded.names.get(id) ?? id, "speech"),
          cite,
        );
        if (source === undefined) continue;
        reasons.push(cite);
        said.push(source);
      } else kept.push({ ...cite, policyRule });
    }
    const met = [
      MET_WITH[regard.response](this.matching === "runtime" ? "friend" : from),
      ...(said.length > 0
        ? [`I believe: ${said.map(({ claim }) => claim).join("; ")}.`]
        : kept.some(({ policyRule }) => ownsUpTo(policyRule))
          ? [MEMORY_WITHHOLDING_NOTICE]
          : []),
    ];
    if (regard.response !== "question")
      return {
        ...base,
        answer: met.join(" "),
        cited: reasons,
        withheld: kept,
        ...(said.length > 0 && { sources: said }),
      };
    const further = <T extends ScenarioMemoryCitation>(first: readonly T[], rest: readonly T[]) => [
      ...first,
      ...rest.filter(({ id }) => !first.some((one) => one.id === id)),
    ];
    const all = [...said, ...sources];
    return {
      ...base,
      answer: [...met, answer].join(" "),
      cited: further(reasons, cited),
      withheld: further(kept, withheld),
      ...(all.length > 0 && { sources: all }),
    };
  }
}
