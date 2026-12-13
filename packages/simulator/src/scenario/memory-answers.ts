/// <reference path="./snowball-stemmers.d.ts" />
import {
  ACTOR_MEMORY_CANDIDATE_LIMIT,
  type ActorDisclosure,
  type BeliefRevisedPayload,
  type DisclosureMemoryKind,
  type EpisodeRecordedPayload,
  memorySearchText,
  scriptedMemoryAnswer,
  withholdingRule,
} from "@clockgrove/contracts";
import { newStemmer } from "snowball-stemmers";
import type { ScenarioAnswer, ScenarioMemoryCitation } from "./bundle.js";
import type { AskStep } from "./document.js";
import { compareText } from "./support.js";

interface Candidate extends ScenarioMemoryCitation {
  readonly text: string;
  readonly score: number;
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

function runtimeLexemes(text: string): ReadonlySet<string> {
  return new Set(
    (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
      .filter((word) => !englishStopWords.has(word))
      .map((word) => englishStemmer.stem(word)),
  );
}

function rank(left: Candidate, right: Candidate): number {
  return (
    right.score - left.score || compareText(left.kind, right.kind) || compareText(left.id, right.id)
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
  ) {
    this.#words = this.words(step.question);
  }

  private words(text: string): ReadonlySet<string> {
    return this.matching === "runtime" ? runtimeLexemes(text) : lexemes(text);
  }

  private candidate(kind: DisclosureMemoryKind, id: string, revision: number, text: string) {
    let score = 0;
    for (const word of this.words(text)) if (this.#words.has(word)) score += 1;
    return score === 0 ? undefined : { kind, id, revision, text, score };
  }

  /** Keep only the best candidates per pending question, even in a summarised run. */
  consider(episode: EpisodeRecordedPayload): void {
    const candidate = this.candidate(
      "episode",
      episode.episodeId,
      1,
      memorySearchText("episode", episode),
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

  answer(beliefs: Iterable<BeliefRevisedPayload>, disclosure?: ActorDisclosure): ScenarioAnswer {
    const candidates = [...this.#episodes];
    for (const belief of beliefs) {
      if (belief.provenance.ownerActorId !== this.step.actor) continue;
      const candidate = this.candidate(
        "belief",
        belief.beliefId,
        belief.revision,
        memorySearchText("belief", belief),
      );
      if (candidate !== undefined) keepCandidate(candidates, candidate);
    }
    const texts: string[] = [];
    const cited: ScenarioMemoryCitation[] = [];
    const withheld: (ScenarioMemoryCitation & { readonly policyRule: string })[] = [];
    for (const { kind, id, revision, text } of candidates) {
      const policyRule =
        disclosure === undefined ? undefined : withholdingRule(disclosure, kind, text);
      if (policyRule === undefined) {
        texts.push(text);
        cited.push({ kind, id, revision });
      } else withheld.push({ kind, id, revision, policyRule });
    }
    return {
      mode: "cognitive",
      step: this.step.key,
      actor: this.step.actor,
      question: this.step.question,
      answer: scriptedMemoryAnswer(texts, withheld.length),
      cited,
      withheld,
    };
  }
}
