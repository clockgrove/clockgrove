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

  constructor(readonly step: AskStep) {
    this.#words = lexemes(step.question);
  }

  private candidate(kind: DisclosureMemoryKind, id: string, revision: number, text: string) {
    let score = 0;
    for (const word of lexemes(text)) if (this.#words.has(word)) score += 1;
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
