import {
  ACTOR_MEMORY_CANDIDATE_LIMIT,
  type ContextExclusionRule,
  type ContextManifestEntry,
  type ContextRankFeatures,
  type ContextSection,
  type DocumentKind,
  type DocumentOperation,
  type DocumentRefusalCode,
  type KnownFrom,
  type KnownRecord,
  MAX_ACTOR_DOCUMENTS,
  MAX_DOCUMENT_OCTETS,
  ownsUpTo,
  resolveDocumentPath,
  skillListItems,
  skillSections,
  type WriteClass,
} from "@clockgrove/contracts";
import { personalitySchema, type StancesHeard } from "@clockgrove/domain";
import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";

/** Validates an authored component before its communication style enters Talk context. */
export function personalityCommunicationStyle(value: unknown): string {
  return personalitySchema.parse(value).communicationStyle;
}

/**
 * Authorized context assembly (Wave 5 §9, RW-0505; `docs/protocols/context-assembly.md`). Each
 * candidate is decided from its metadata alone; only an authorized candidate's text is read. The
 * ordering, token estimate and truncation are pure functions of the recorded inputs, so the same
 * inputs assemble the same manifest and prompt.
 */

/** Decision (issue 17 default): a turn's context holds at most 4,096 estimated tokens. */
export const CONTEXT_TOKEN_BUDGET = 4096;
/**
 * Decision: the newest 16 messages of the session are history candidates (eight turns), so a turn
 * reads a bounded number of protected messages however long its session grows.
 */
export const CONTEXT_HISTORY_WINDOW = 16;
/** Decision (issue 359): a world's history window is 1 to 64 messages, 4 times the default. */
export const CONTEXT_HISTORY_WINDOW_RANGE = [1, 64] as const;
/**
 * Decision (issue 359): whenever the session has history, actor-writable documents leave a quarter
 * of the budget to recent history, and every actor-writable document but the session's own summary
 * also leaves the summary's whole size (up to what the history reserve leaves), so a large working
 * document cannot crowd either out. Protected and governed documents are decided against the whole
 * budget. A reserve nothing uses goes to history, which is decided last.
 *
 * Why a quarter: under the default budget it is 1,024 estimated tokens, four chat lines of the
 * largest size (`MAX_CONVERSATION_TEXT_OCTETS`, 256 tokens) or 64 tokens for each message of the
 * full 16-message window, while the three quarters left (3,072 tokens) still admit a full-size
 * version (8,192 bytes, 2,048 tokens) beside the largest input and a summary of up to 768 tokens.
 * The trade is deliberate: past that, a full-size working document gives way to the summary and
 * history, which is the crowding-out this share exists to prevent.
 */
export const CONTEXT_HISTORY_SHARE = 0.25;
export const CONTEXT_PROMPT_VERSION = "context-prompt-v1";
/**
 * Decision (issue 486): a turn's search yields at most 20 of the actor's own beliefs and episodes,
 * from the 4,096-token budget at about 200 tokens a short item. The search applies it
 * (`actor_memory_candidates`, migration 0098) and `memoryDecisions` applies it again to whatever
 * reaches assembly, so a manifest holds at most 20 such entries (0099's entry bound).
 */
export const RETRIEVAL_CANDIDATE_LIMIT = ACTOR_MEMORY_CANDIDATE_LIMIT;
/**
 * The most entries one manifest can hold, as `assembleContext` builds it: one per document candidate
 * (an actor holds at most `MAX_ACTOR_DOCUMENTS`), one per message of the largest history window, one
 * for the input, one for optional Personality, and one per retrieved memory (at most `RETRIEVAL_CANDIDATE_LIMIT`). The `retrieval`
 * unavailable marker replaces memories; the vector fallback marker can accompany them.
 * `context_manifests_entries_check` (`db/schema/14_ingestion.sql`) carries the same figure;
 * `apps/runtime/test/context-manifest-bound.postgres.test.ts` pins the two together.
 */
export const CONTEXT_MANIFEST_MAX_ENTRIES =
  MAX_ACTOR_DOCUMENTS + CONTEXT_HISTORY_WINDOW_RANGE[1] + 2 + RETRIEVAL_CANDIDATE_LIMIT * 3 + 3;

const encoder = new TextEncoder();

/** Decision: ceil(UTF-8 bytes / 4), the common estimate for English text; no tokenizer is bound. */
export function estimateTokens(text: string): number {
  return Math.ceil(encoder.encode(text).length / 4);
}

/**
 * The most the model gateway's input measure (UTF-8 bytes, `inputTokenBound`) can charge for one
 * estimated token once rendered: an estimated token is at most 4 bytes, and JSON string escaping
 * turns one byte into at most 6 (`\u0000`).
 */
export const MEASURED_TOKENS_PER_ESTIMATED_TOKEN = 24;

/** The least input limit that leaves room for one estimated token beside the fixed parts. */
export function minimumInputLimitTokens(fixedInputTokens: number): number {
  return fixedInputTokens + MEASURED_TOKENS_PER_ESTIMATED_TOKEN;
}

/**
 * A turn's context budget under a model route's input limit, both in the gateway's measure: the
 * decided budget, lowered to whatever room the limit leaves after the request's fixed parts
 * (instructions, tool catalog, schemas, prompt framing). A limit with no room for one estimated
 * token is refused rather than clamped, so no turn silently assembles without its context.
 */
export function contextTokenBudget(
  inputLimitTokens: number,
  fixedInputTokens: number,
  budget: number = CONTEXT_TOKEN_BUDGET,
): number {
  const minimum = minimumInputLimitTokens(fixedInputTokens);
  if (!(inputLimitTokens >= minimum))
    throw new RangeError(
      `input limit ${inputLimitTokens} leaves no context room beside the request's fixed parts (${fixedInputTokens}); the minimum is ${minimum}`,
    );
  const room = Math.floor(
    (inputLimitTokens - fixedInputTokens) / MEASURED_TOKENS_PER_ESTIMATED_TOKEN,
  );
  return Math.min(budget, room);
}

/** The same estimate from a stored byte length, so the budget is decided before any text is read. */
export function tokensOfBytes(byteLength: number): number {
  return Math.ceil(byteLength / 4);
}

export function sourceHash(text: string): string {
  return sha256Hex(encoder.encode(text));
}

/** Metadata admitted for the actor and session. Private candidates never enter a turn's manifest. */
export interface DocumentCandidate {
  readonly documentId: string;
  readonly scope?: "actor" | "relationship" | "space" | "world";
  readonly path: string;
  readonly kind: DocumentKind;
  readonly writeClass: WriteClass;
  readonly sessionId: string | null;
  readonly foreignSession: boolean;
  readonly state: "active" | "archived";
  readonly version: number;
  readonly sourceHash: string | null;
  /** The head version's estimated tokens, from its stored byte length. */
  readonly tokens: number | null;
}

/**
 * One of the actor's own current belief revisions or `direct` episodes the turn's search found,
 * already scoped to the turn (migration 0098): its key, its text's hash and estimate, and its rank.
 */
export interface MemoryCandidate {
  readonly kind: "belief" | "episode" | "source";
  readonly scope?: "actor" | "space" | "world";
  readonly chunkOrdinal?: number;
  readonly indexVersion?: number;
  readonly sourceId: string;
  readonly revision: number;
  readonly sourceHash: string;
  /** Estimated tokens for the rendered memory or source passage. */
  readonly tokens: number;
  /** `ts_rank` in millionths. */
  readonly score: number;
  readonly relationship: number;
  readonly semantic?: ContextRankFeatures["semantic"];
  /** An installed disclosure rule matched this memory before budgeting. */
  readonly withheldBy?: string;
  readonly notSelected?: boolean;
}

/** Additive paging on the bounded lexical retrieval port. */
export interface RetrievalPageRequest {
  readonly limit: number;
  readonly cursor?: string;
  /** Caller-owned key; never persisted in a manifest. */
  readonly signingKey: Uint8Array;
}

export interface RetrievalPage {
  readonly candidates: readonly MemoryCandidate[];
  readonly texts: ReadonlyMap<string, string>;
  readonly nextCursor?: string;
  readonly indexVersion: number;
}

/** The key a retrieved memory's text is read under. */
export function memoryKey(
  memory: Pick<MemoryCandidate, "kind" | "sourceId" | "revision" | "chunkOrdinal">,
): string {
  return `${memory.kind}:${memory.sourceId}@${memory.revision}${memory.chunkOrdinal === undefined ? "" : `:${memory.chunkOrdinal}`}`;
}

export interface MessageCandidate {
  readonly messageId: string;
  readonly sequence: number;
  readonly role: "caretaker" | "actor";
}

export interface ContextInputs {
  readonly sessionId: string;
  readonly inputMessageId: string;
  /** The session's message count: the input is message `inputRevision + 1`. */
  readonly inputRevision: number;
  /** The budget the turn was assembled under; a reassembly uses the manifest's recorded one. */
  readonly tokenBudget: number;
  readonly documents: readonly DocumentCandidate[];
  /** Captured public-scene component value; manifests retain it for exact reassembly. */
  readonly personality?: { readonly actorId: string; readonly communicationStyle: string };
  /** The session's messages up to the input revision, any order. */
  readonly messages: readonly MessageCandidate[];
  /** The newest messages that are history candidates; `CONTEXT_HISTORY_WINDOW` by default. */
  readonly historyWindow?: number;
  /**
   * How documents are decided: `shares` (the reserves of issue 359, the default for every new
   * turn) or `whole_budget`, every document against the whole budget, the rule manifests recorded
   * before the shares ran under. Only a reassembly names `whole_budget`.
   */
  readonly decisionRule?: ContextDecisionRule;
  /**
   * The turn's retrieved memories, most relevant first, or `unavailable` when the search failed or
   * passed its deadline. Absent or empty, the turn assembles exactly as before retrieval existed.
   */
  readonly retrieved?: readonly MemoryCandidate[] | "unavailable";
  readonly vectorUnavailable?: boolean;
  readonly selectionCallId?: string;
  /** Whether the installed pack declares a disclosure policy for this cognitive actor. */
  readonly declaresDisclosure?: true;
  /** Reassembly preserves whether the manifest recorded empty-scope evidence. */
  readonly recordedEmptyScopes?: boolean;
  /** Scopes the installed actor policy removes before candidate lookup. */
  readonly excludedScopes?: readonly ContextManifestEntry["scope"][];
}

/** The document decision rules, newest first; a reassembly tries each until one reproduces. */
export const CONTEXT_DECISION_RULES = ["shares", "whole_budget"] as const;
export type ContextDecisionRule = (typeof CONTEXT_DECISION_RULES)[number];

export type ContextSource =
  | { readonly source: "document"; readonly documentId: string; readonly version: number }
  | { readonly source: "message"; readonly sequence: number }
  | { readonly source: "input" };

export interface PromptPart {
  readonly section: ContextSection;
  readonly label: string;
  readonly version: number;
  readonly text: string;
  /** How the actor knows a memory; absent for any other part and where its records do not say. */
  readonly known?: MemorySource;
}

/** How an actor knows one of its memories, and the record that says so (`answer-grounding.md`). */
export interface MemorySource extends KnownFrom {
  /** Identified doer of this admitted deed belief. */
  readonly doerId?: string;
  /** The actor remembers hearing its own spoken answer. */
  readonly ownAnswer?: true;
  /** A speaker can recall answering without citing the answer as evidence for its claim. */
  readonly recallOnly?: true;
  /** A personal transfer supported by this admitted record. */
  readonly transfer?: {
    readonly action: "found" | "left" | "gave away" | "received";
    readonly thing: string;
    readonly place: string;
  };
  /** What the pack calls each teller of it, by ID. */
  readonly names?: Readonly<Record<string, string>>;
  readonly record: KnownRecord;
}

/** One memory of a prompt that a reply can say, under the key the prompt gives it. */
export interface PromptMemory extends MemorySource {
  readonly key: string;
  readonly text: string;
}

export interface AssembledContext {
  readonly tokenBudget: number;
  readonly tokensUsed: number;
  readonly manifestHash: string;
  readonly entries: readonly ContextManifestEntry[];
  /** Included sources in prompt order. */
  readonly parts: readonly PromptPart[];
  readonly input: string;
  readonly withheld?: number;
}

const KIND_ORDER: readonly DocumentKind[] = [
  "identity",
  "policy",
  "goals",
  "skill",
  "summary",
  "working_context",
  "session_summary",
  "field-guide",
];
const SECTION: Readonly<Record<WriteClass, ContextSection>> = {
  protected: "protected",
  governed: "governed",
  actor_writable: "untrusted",
};

/** The authorization decision for a document, from metadata only; `null` admits it. */
export function documentExclusion(
  document: DocumentCandidate,
  sessionId: string,
): ContextExclusionRule | null {
  if (document.foreignSession || (document.sessionId !== null && document.sessionId !== sessionId))
    return "other_session_private";
  if (document.state === "archived") return "document_archived";
  return null;
}

/** Order authorized documents by kind, then path, then ID. */
function ordered(documents: readonly DocumentCandidate[], sessionId: string): DocumentCandidate[] {
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const visible = documents.filter(
    (document) => documentExclusion(document, sessionId) !== "other_session_private",
  );
  return visible.sort(
    (a, b) =>
      KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
      compare(a.path, b.path) ||
      compare(a.documentId, b.documentId),
  );
}

export interface DocumentDecision {
  readonly document: DocumentCandidate;
  /** `null` admits the document into the prompt; only then is its text read. */
  readonly rule: ContextExclusionRule | null;
}

/**
 * Decides every document from metadata alone, after the input's tokens are reserved: the
 * authorization rules first, then the budget from the stored length. Protected and governed
 * documents are decided against the whole budget, as before the shares. Actor-writable documents
 * leave the history reserve (`CONTEXT_HISTORY_SHARE`) free, and every one but the session's own
 * summary also leaves the summary's whole size free while it still fits, so the summary is decided
 * as if ahead of them. A caller can therefore fetch exactly the admitted texts at once before
 * assembling.
 */
function personalityAdmissionTokens(inputs: ContextInputs, inputTokens: number): number {
  const tokens =
    inputs.personality === undefined
      ? 0
      : estimateTokens(`Communication style: ${inputs.personality.communicationStyle}`);
  return inputTokens + tokens <= inputs.tokenBudget ? inputTokens + tokens : inputTokens;
}

export function documentDecisions(
  inputs: ContextInputs,
  inputTokens: number,
): readonly DocumentDecision[] {
  const budget = inputs.tokenBudget;
  const shares = (inputs.decisionRule ?? "shares") === "shares";
  const reserve = historyReserve(inputs);
  const summary = inputs.documents.find(
    (document) =>
      ownSummary(document, inputs.sessionId) &&
      documentExclusion(document, inputs.sessionId) === null,
  );
  const summaryTokens = summary?.tokens ?? 0;
  let used = personalityAdmissionTokens(inputs, inputTokens);
  const documents = inputs.documents.filter(
    (document) =>
      document.scope === undefined ||
      document.scope === "actor" ||
      !inputs.excludedScopes?.includes(document.scope),
  );
  return ordered(documents, inputs.sessionId).map((document) => {
    const rule = documentExclusion(document, inputs.sessionId);
    if (rule !== null) return { document, rule };
    const tokens = document.tokens ?? 0;
    let limit = budget;
    if (shares && document.writeClass === "actor_writable") {
      limit -= reserve;
      // The summary's room is kept only while the summary itself would still be admitted.
      if (document !== summary && used + summaryTokens <= limit) limit -= summaryTokens;
    }
    if (used + tokens > limit) return { document, rule: "token_budget" as const };
    used += tokens;
    return { document, rule: null };
  });
}

export interface MemoryDecision {
  readonly memory: MemoryCandidate;
  /** The memory's place in search order, from 1. */
  readonly position: number;
  /** `null` admits it. */
  readonly rule: "token_budget" | "disclosure_withheld" | "not_selected" | null;
}

/**
 * The decision for each retrieved memory, from its metadata alone (the first
 * `RETRIEVAL_CANDIDATE_LIMIT`, in rank order): after the admitted documents, against the budget
 * less the history reserve. A caller can therefore read exactly the admitted texts before
 * assembling, as it does for documents.
 */
export function memoryDecisions(
  inputs: ContextInputs,
  inputTokens: number,
): readonly MemoryDecision[] {
  const retrieved = inputs.retrieved;
  if (retrieved === undefined || retrieved === "unavailable") return [];
  let used = personalityAdmissionTokens(inputs, inputTokens);
  for (const { document, rule } of documentDecisions(inputs, inputTokens))
    if (rule === null) used += document.tokens ?? 0;
  const limit = inputs.tokenBudget - historyReserve(inputs);
  const counts = new Map<string, number>();
  return retrieved
    .filter((memory) => {
      const scope = memory.scope ?? "actor";
      const count = counts.get(scope) ?? 0;
      counts.set(scope, count + 1);
      return count < RETRIEVAL_CANDIDATE_LIMIT;
    })
    .map((memory, index) => {
      if (memory.withheldBy !== undefined)
        return { memory, position: index + 1, rule: "disclosure_withheld" as const };
      if (memory.notSelected) return { memory, position: index + 1, rule: "not_selected" as const };
      const fits = used + memory.tokens <= limit;
      if (fits) used += memory.tokens;
      return { memory, position: index + 1, rule: fits ? null : ("token_budget" as const) };
    });
}

/** The budget kept for history under the shares, whenever the session has history; else 0. */
function historyReserve(inputs: ContextInputs): number {
  return (inputs.decisionRule ?? "shares") === "shares" && historyCandidates(inputs).length
    ? Math.floor(inputs.tokenBudget * CONTEXT_HISTORY_SHARE)
    : 0;
}

/** The session's own summary, the one document the summary share is kept for. */
function ownSummary(document: DocumentCandidate, sessionId: string): boolean {
  return (
    document.kind === "session_summary" &&
    !document.foreignSession &&
    document.sessionId === sessionId
  );
}

/** The history candidates, newest first: the window's newest messages at or before the input. */
function historyCandidates(inputs: ContextInputs): MessageCandidate[] {
  return inputs.messages
    .filter((message) => message.sequence <= inputs.inputRevision)
    .sort((a, b) => b.sequence - a.sequence)
    .slice(0, inputs.historyWindow ?? CONTEXT_HISTORY_WINDOW);
}

interface Draft {
  entry: Omit<ContextManifestEntry, "promptOrder">;
  text: string;
  order: number;
  known?: MemorySource | undefined;
}

/**
 * Decides every candidate, reads only the admitted ones through `read`, then orders and truncates
 * them under the budget: the input first, then documents by kind and path, then retrieved memories
 * in rank order against the budget less the history reserve, then history newest first, keeping a
 * contiguous newest suffix. Protected documents can only enter the protected
 * section and every untrusted source carries the untrusted label. `known` holds how the actor knows
 * each memory, by `memoryKey`: it travels with the memory's part, outside the manifest and its hash.
 */
export async function assembleContext(
  inputs: ContextInputs,
  read: (source: ContextSource) => Promise<string>,
  readMemory: (memory: MemoryCandidate) => Promise<string> = async () => {
    throw new Error("retrieved memory unreadable");
  },
  known: ReadonlyMap<string, MemorySource> = new Map(),
): Promise<AssembledContext> {
  const drafts: Draft[] = [];
  const input = await read({ source: "input" });
  let used = estimateTokens(input);
  if (inputs.personality !== undefined) {
    const { actorId, communicationStyle } = inputs.personality;
    const text = `Communication style: ${communicationStyle}`;
    const tokens = estimateTokens(text);
    const admitted = used + tokens <= inputs.tokenBudget;
    drafts.push({
      entry: {
        source: "personality",
        sourceId: actorId,
        version: 1,
        label: `personality/communication-style:${communicationStyle}`,
        scope: "actor",
        writeClass: null,
        sessionId: null,
        state: "active",
        sourceHash: sourceHash(text),
        tokens,
        decision: admitted ? "included" : "excluded",
        rule: admitted ? null : "token_budget",
        section: admitted ? "untrusted" : null,
        trust: "untrusted",
      },
      text: admitted ? text : "",
      order: admitted ? 3 : 0,
    });
    if (admitted) used += tokens;
  }
  const memories = memoryDecisions(inputs, estimateTokens(input));
  const included = (tokens: number) => used + tokens <= inputs.tokenBudget;
  for (const { document, rule } of documentDecisions(inputs, estimateTokens(input))) {
    const base = {
      source: "document" as const,
      sourceId: document.documentId,
      version: document.version,
      label: document.path,
      scope:
        document.foreignSession || document.sessionId !== null
          ? ("session" as const)
          : (document.scope ?? "actor"),
      writeClass: document.writeClass,
      sessionId: document.sessionId,
      state: document.state,
      trust:
        document.writeClass === "actor_writable" || document.kind === "summary"
          ? ("untrusted" as const)
          : ("trusted" as const),
    };
    if (rule !== null) {
      // Never read: the recorded hash and estimate are the candidate's own metadata.
      drafts.push({
        entry: {
          ...base,
          sourceHash: document.sourceHash,
          tokens: rule === "token_budget" ? (document.tokens ?? 0) : 0,
          decision: "excluded",
          rule,
          section: null,
        },
        text: "",
        order: 0,
      });
      continue;
    }
    const text = await read({
      source: "document",
      documentId: document.documentId,
      version: document.version,
    });
    const tokens = estimateTokens(text);
    if (tokens !== document.tokens || sourceHash(text) !== document.sourceHash)
      throw new Error("context document differs from its candidate metadata");
    used += tokens;
    const section = document.kind === "summary" ? "untrusted" : SECTION[document.writeClass];
    drafts.push({
      entry: {
        ...base,
        sourceHash: sourceHash(text),
        tokens,
        decision: "included",
        rule: null,
        section,
      },
      text,
      order: 1 + ["protected", "governed", "untrusted"].indexOf(section),
    });
  }
  if (inputs.vectorUnavailable || inputs.selectionCallId)
    drafts.push({
      entry: {
        source: "retrieval",
        sourceId: inputs.selectionCallId ? "memory_selection" : "vector",
        version: 0,
        label: inputs.selectionCallId ?? "retrieval",
        scope: "actor",
        writeClass: null,
        sessionId: null,
        state: "active",
        sourceHash: null,
        tokens: 0,
        decision: "excluded",
        rule: inputs.vectorUnavailable ? "vector_unavailable" : "selection_recorded",
        section: null,
        trust: "untrusted",
      },
      text: "",
      order: 0,
    });
  if (inputs.retrieved === "unavailable")
    drafts.push({
      entry: {
        source: "retrieval",
        sourceId: "actor_memory",
        version: 0,
        label: "retrieval",
        scope: "actor",
        writeClass: null,
        sessionId: null,
        state: "active",
        sourceHash: null,
        tokens: 0,
        decision: "excluded",
        rule: "retrieval_unavailable",
        section: null,
        trust: "untrusted",
      },
      text: "",
      order: 0,
    });
  else {
    for (const { memory, position, rule } of memories) {
      const base = {
        source: memory.kind,
        sourceId: memory.sourceId,
        version: memory.revision,
        label: memory.kind,
        scope: memory.scope ?? ("actor" as const),
        ...(memory.chunkOrdinal === undefined ? {} : { chunkOrdinal: memory.chunkOrdinal }),
        ...(memory.indexVersion === undefined ? {} : { indexVersion: memory.indexVersion }),
        writeClass: null,
        sessionId: null,
        state: "active" as const,
        sourceHash: memory.sourceHash,
        tokens: rule === "disclosure_withheld" ? 0 : memory.tokens,
        trust: "untrusted" as const,
      };
      const rank = {
        score: memory.score,
        relationship: memory.relationship,
        position,
        ...(memory.semantic === undefined ? {} : { semantic: memory.semantic }),
      };
      if (rule !== null) {
        drafts.push({
          entry: {
            ...base,
            decision: "excluded",
            rule,
            section: null,
            rank,
            ...(memory.withheldBy === undefined ? {} : { policyRule: memory.withheldBy }),
          },
          text: "",
          order: 0,
        });
        continue;
      }
      const text = await readMemory(memory);
      if (
        estimateTokens(text) !== memory.tokens ||
        // Keyed belief and episode reads bind the index hash before rendering.
        (memory.kind === "source" && sourceHash(text) !== memory.sourceHash)
      )
        throw new Error("retrieved memory differs from its candidate metadata");
      used += memory.tokens;
      drafts.push({
        entry: { ...base, decision: "included", rule: null, section: "untrusted", rank },
        text,
        known: known.get(memoryKey(memory)),
        // After the actor-writable documents, before history.
        order: 3.5,
      });
    }
  }
  const history = historyCandidates(inputs);
  let truncated = false;
  for (const message of history) {
    const text = await read({ source: "message", sequence: message.sequence });
    const tokens = estimateTokens(text);
    const fits = !truncated && included(tokens);
    if (fits) used += tokens;
    else truncated = true;
    drafts.push({
      entry: {
        source: "message",
        sourceId: message.messageId,
        version: message.sequence,
        label: message.role,
        scope: "session",
        writeClass: null,
        sessionId: inputs.sessionId,
        state: "active",
        sourceHash: sourceHash(text),
        tokens,
        decision: fits ? "included" : "excluded",
        rule: fits ? null : "token_budget",
        section: fits ? "untrusted" : null,
        trust: "untrusted",
      },
      text,
      // History follows the documents, oldest first.
      order: fits ? 4 + message.sequence / (inputs.inputRevision + 1) : 0,
    });
  }
  drafts.push({
    entry: {
      source: "input",
      sourceId: inputs.inputMessageId,
      version: inputs.inputRevision + 1,
      label: "caretaker",
      scope: "session",
      writeClass: null,
      sessionId: inputs.sessionId,
      state: "active",
      sourceHash: sourceHash(input),
      tokens: estimateTokens(input),
      decision: "included",
      rule: null,
      section: "untrusted",
      trust: "untrusted",
    },
    text: input,
    order: 6,
  });
  const excludedScopes = new Set(inputs.excludedScopes ?? []);
  // Empty scopes explain retrieval alongside context candidates. A bare input stays input-only.
  const markEmptyScopes =
    inputs.recordedEmptyScopes ??
    (inputs.retrieved !== "unavailable" &&
      drafts.some(({ entry }) => entry.source !== "input" && entry.source !== "retrieval"));
  const scopeMarkers = (
    ["session", "actor", "relationship", "space", "neighbourhood", "world"] as const
  ).filter(
    (scope) =>
      excludedScopes.has(scope) ||
      (markEmptyScopes &&
        (scope === "relationship" || scope === "neighbourhood") &&
        !drafts.some(({ entry }) => entry.scope === scope && entry.source === "document")),
  );
  for (const scope of scopeMarkers)
    drafts.push({
      entry: {
        source: "retrieval",
        sourceId: scope,
        version: 0,
        label: scope,
        scope,
        writeClass: null,
        sessionId: null,
        state: "active",
        sourceHash: null,
        tokens: 0,
        decision: "excluded",
        rule: excludedScopes.has(scope) ? "scope_policy" : "scope_empty",
        section: null,
        trust: "untrusted",
      },
      text: "",
      order: 0,
    });
  const ordered = drafts
    .map((draft, index) => ({ draft, index }))
    .filter(({ draft }) => draft.order > 0)
    .sort((a, b) => a.draft.order - b.draft.order || a.index - b.index);
  const promptOrder = new Map(ordered.map(({ draft }, position) => [draft, position + 1]));
  const scopeOrder = {
    session: 0,
    actor: 1,
    relationship: 2,
    space: 3,
    neighbourhood: 4,
    world: 5,
  };
  const isRetrieval = (draft: Draft) =>
    ["belief", "episode", "source", "retrieval"].includes(draft.entry.source);
  const retrievalDrafts = drafts
    .filter(isRetrieval)
    .sort((a, b) => scopeOrder[a.entry.scope] - scopeOrder[b.entry.scope]);
  let retrievalIndex = 0;
  const entries: ContextManifestEntry[] = drafts
    .map((draft) => (isRetrieval(draft) ? retrievalDrafts[retrievalIndex++]! : draft))
    .map((draft) => ({
      ...draft.entry,
      promptOrder: promptOrder.get(draft) ?? null,
    }));
  return {
    tokenBudget: inputs.tokenBudget,
    tokensUsed: used,
    manifestHash: manifestHash(inputs, entries),
    entries,
    parts: ordered.map(({ draft }) => ({
      section: draft.entry.section as ContextSection,
      label: draft.entry.label,
      version: draft.entry.version,
      text: draft.text,
      ...(draft.known === undefined ? {} : { known: draft.known }),
    })),
    input,
    ...(inputs.declaresDisclosure === true
      ? {
          withheld: memories.filter(
            ({ memory, rule }) => rule === "disclosure_withheld" && ownsUpTo(memory.withheldBy),
          ).length,
        }
      : {}),
  };
}

/** SHA-256 of the canonical encoding of the revision, budget and entries. */
export function manifestHash(
  inputs: Pick<ContextInputs, "sessionId" | "inputMessageId" | "inputRevision" | "tokenBudget">,
  entries: readonly ContextManifestEntry[],
): string {
  return sha256Hex(
    canonicalBytes({
      sessionId: inputs.sessionId,
      inputMessageId: inputs.inputMessageId,
      inputRevision: inputs.inputRevision,
      tokenBudget: inputs.tokenBudget,
      entries: entries.map((entry) => ({ ...entry })),
    }),
  );
}

/** The candidate inputs a recorded manifest names, so it can be assembled again. */
export function recordedInputs(
  manifest: Pick<
    import("@clockgrove/contracts").ContextManifest,
    "sessionId" | "inputMessageId" | "inputRevision" | "tokenBudget" | "entries"
  >,
): ContextInputs {
  const documents: DocumentCandidate[] = [];
  const messages: MessageCandidate[] = [];
  const memories: { readonly memory: MemoryCandidate; readonly position: number }[] = [];
  let personality: ContextInputs["personality"];
  let unavailable = false;
  let recordedEmptyScopes = false;
  const excludedScopes: ContextManifestEntry["scope"][] = [];
  for (const entry of manifest.entries) {
    if (entry.source === "personality") {
      personality = {
        actorId: entry.sourceId,
        communicationStyle: entry.label.slice("personality/communication-style:".length),
      };
    } else if (entry.source === "document") {
      if (entry.writeClass === null) continue;
      const foreignSession = entry.rule === "other_session_private";
      const kind = foreignSession ? "session_summary" : resolveDocumentPath(entry.label)?.kind;
      if (kind === undefined) continue;
      documents.push({
        documentId: entry.sourceId,
        ...(entry.scope === "relationship" || entry.scope === "space" || entry.scope === "world"
          ? { scope: entry.scope }
          : {}),
        path: entry.label,
        kind,
        writeClass: entry.writeClass,
        sessionId: entry.sessionId,
        foreignSession,
        state: entry.state,
        version: entry.version,
        sourceHash: entry.sourceHash,
        // An entry decided on the budget or included records the estimate it was decided on.
        tokens: entry.rule === null || entry.rule === "token_budget" ? entry.tokens : null,
      });
    } else if (entry.source === "message")
      messages.push({
        messageId: entry.sourceId,
        sequence: entry.version,
        role: entry.label === "actor" ? "actor" : "caretaker",
      });
    else if (
      (entry.source === "belief" || entry.source === "episode" || entry.source === "source") &&
      entry.rank
    ) {
      const withheld = entry.rule === "disclosure_withheld";
      if (withheld && entry.policyRule === undefined)
        throw new Error("a withheld memory has no disclosure rule");
      memories.push({
        memory: {
          kind: entry.source,
          ...(entry.scope === "space" || entry.scope === "world" ? { scope: entry.scope } : {}),
          ...(entry.chunkOrdinal === undefined ? {} : { chunkOrdinal: entry.chunkOrdinal }),
          ...(entry.indexVersion === undefined ? {} : { indexVersion: entry.indexVersion }),
          sourceId: entry.sourceId,
          revision: entry.version,
          sourceHash: entry.sourceHash ?? "",
          tokens: entry.tokens,
          score: entry.rank.score,
          relationship: entry.rank.relationship,
          ...(entry.rank.semantic === undefined ? {} : { semantic: entry.rank.semantic }),
          ...(withheld ? { withheldBy: entry.policyRule } : {}),
          ...(entry.rule === "not_selected" ? { notSelected: true } : {}),
        },
        position: entry.rank.position,
      });
    } else if (entry.source === "retrieval" && entry.rule === "scope_policy")
      excludedScopes.push(entry.scope);
    else if (entry.source === "retrieval" && entry.rule === "scope_empty")
      recordedEmptyScopes = true;
    else if (entry.source === "retrieval" && entry.rule === "retrieval_unavailable")
      unavailable = true;
  }
  const selection = manifest.entries.find(
    (entry) => entry.source === "retrieval" && entry.sourceId === "memory_selection",
  );
  const retrieved = unavailable
    ? ("unavailable" as const)
    : memories.sort((a, b) => a.position - b.position).map(({ memory }) => memory);
  return {
    sessionId: manifest.sessionId,
    inputMessageId: manifest.inputMessageId,
    inputRevision: manifest.inputRevision,
    tokenBudget: manifest.tokenBudget,
    documents,
    messages,
    ...(personality === undefined ? {} : { personality }),
    ...(excludedScopes.length ? { excludedScopes } : {}),
    // The recorded history entries are the turn's window, whatever the world's window was.
    historyWindow: messages.length,
    recordedEmptyScopes,
    ...(memories.some(({ memory }) => memory.withheldBy !== undefined) || excludedScopes.length
      ? { declaresDisclosure: true }
      : {}),
    ...(selection ? { selectionCallId: selection.label } : {}),
    ...(manifest.entries.some((entry) => entry.rule === "vector_unavailable")
      ? { vectorUnavailable: true }
      : {}),
    retrieved,
  };
}

/** The exact prompt the model reads: sections in order, each untrusted part labelled. */
export function renderPrompt(
  header: Readonly<Record<string, string | number | StancesHeard>>,
  context: AssembledContext,
): string {
  const keys = new Map(
    context.parts.filter((part) => part.known).map((part, index) => [part, `m${index + 1}`]),
  );
  const section = (name: ContextSection) =>
    context.parts
      .filter((part) => part.section === name)
      .map((part) => ({
        ...(name === "untrusted" ? { trust: "untrusted" } : {}),
        source: part.label,
        version: part.version,
        ...(part.known === undefined
          ? {}
          : { [part.known.recallOnly ? "recallKey" : "key"]: keys.get(part), known: part.known }),
        text: part.text,
      }));
  return JSON.stringify({
    ...header,
    promptVersion: CONTEXT_PROMPT_VERSION,
    manifestHash: context.manifestHash,
    ...(context.withheld === undefined ? {} : { withheld: context.withheld }),
    protected: section("protected"),
    governed: section("governed"),
    untrusted: section("untrusted"),
  });
}

/** What a stored prompt says of the actor's memories. */
export interface PromptDisclosure {
  readonly withheld: number;
  /** Every admitted belief and episode. */
  readonly texts: readonly string[];
  /** The memories whose source is recorded, which are all a reply may say. */
  readonly memories: readonly PromptMemory[];
}

/** Reads a stored prompt's first JSON line. Tool evidence, if any, is framed after it. */
function storedPrompt(prompt: string) {
  const [header] = prompt.split("\n", 1);
  if (header === undefined || !header.startsWith("{")) return undefined;
  let value: {
    promptVersion?: unknown;
    withheld?: unknown;
    untrusted?: readonly {
      readonly source?: string;
      readonly text?: unknown;
      readonly key?: string;
      readonly recallKey?: string;
      readonly known?: MemorySource;
    }[];
  };
  try {
    value = JSON.parse(header);
  } catch {
    return undefined;
  }
  const { promptVersion, withheld, untrusted } = value;
  return promptVersion === CONTEXT_PROMPT_VERSION && Array.isArray(untrusted)
    ? { withheld, untrusted }
    : undefined;
}

function readMemories(
  stored: ReturnType<typeof storedPrompt>,
  includeRecall: boolean,
): readonly PromptMemory[] {
  return (stored?.untrusted ?? []).flatMap(({ key, recallKey, known, text }) => {
    const id = key ?? (includeRecall ? recallKey : undefined);
    return id !== undefined && known !== undefined && typeof text === "string"
      ? [{ key: id, text, ...known }]
      : [];
  });
}

/** Memories a model can cite as evidence for a claim. */
export function promptMemories(prompt: string): readonly PromptMemory[] {
  return readMemories(storedPrompt(prompt), false);
}

/** Keep the speaker's answer keys separate from evidence when resolving repeated claims. */
export function promptReplyMemories(prompt: string) {
  const stored = storedPrompt(prompt);
  const ownAnswerKeys = new Set<string>();
  for (const { recallKey, known } of stored?.untrusted ?? []) {
    if (recallKey && known?.ownAnswer) ownAnswerKeys.add(recallKey);
  }
  return { memories: readMemories(stored, false), ownAnswerKeys };
}

/** The withheld count and admitted memories of a stored prompt whose pack declares disclosure. */
export function promptDisclosure(prompt: string): PromptDisclosure | undefined {
  const stored = storedPrompt(prompt);
  if (
    stored === undefined ||
    typeof stored.withheld !== "number" ||
    !Number.isSafeInteger(stored.withheld) ||
    stored.withheld < 0
  )
    return undefined;
  const texts = stored.untrusted.flatMap((part) =>
    (part?.source === "belief" || part?.source === "episode") && typeof part.text === "string"
      ? [part.text]
      : [],
  );
  return { withheld: stored.withheld, texts, memories: readMemories(stored, true) };
}

/** A document change a model proposes: a path it returned and the content to write there. */
export interface DocumentProposal {
  readonly path: string;
  readonly content: string;
}

/**
 * What a model's skill proposal is validated against (issue 500): the entries of its own turn's
 * context manifest and the capabilities the actor holds this turn (granted, not revoked). Only the
 * turn's reply carries it; a `document.write` call never does, so it never reaches a governed path.
 */
export interface SkillValidationContext {
  readonly entries: readonly ContextManifestEntry[];
  readonly capabilities: readonly string[];
}

/** A skill's required sections, each a level-2 heading line with a non-blank body (issue 500). */
export const SKILL_SECTIONS = [
  "Trigger",
  "Preconditions",
  "Steps",
  "Capabilities",
  "Evidence",
  "Confidence",
  "Owner and scope",
  "Safety class",
] as const;
export type SkillSection = (typeof SKILL_SECTIONS)[number];

const SKILL_CITATION = /^(belief|episode|document):(\S+)@([1-9][0-9]{0,9})$/;

/**
 * The deterministic validation that adopts a model's skill (issue 500), or the refusal code.
 *
 * - Every `SKILL_SECTIONS` heading is present with a non-blank body (`skill_section_missing`); the
 *   Evidence section holds at least one citation.
 * - Every Evidence list item is a citation `belief:<id>@<revision>`, `episode:<id>@<revision>` or
 *   `document:<documentId>@<version>` naming an entry the turn's manifest included
 *   (`skill_citation_refused`).
 * - Every Capabilities list item is a capability the actor holds this turn
 *   (`skill_capability_not_granted`).
 */
export function skillRefusal(
  content: string,
  context: SkillValidationContext,
): DocumentRefusalCode | undefined {
  const sections = skillSections(content);
  for (const name of SKILL_SECTIONS) {
    const body = sections.get(name);
    if (body === undefined || !body.some((line) => line.trim() !== ""))
      return "skill_section_missing";
  }
  const citations = skillListItems(sections.get("Evidence") ?? []);
  if (citations.length === 0) return "skill_section_missing";
  const included = new Set(
    context.entries
      .filter((entry) => entry.decision === "included")
      .map((entry) => `${entry.source}:${entry.sourceId}@${entry.version}`),
  );
  for (const citation of citations)
    if (!SKILL_CITATION.test(citation) || !included.has(citation)) return "skill_citation_refused";
  const held = new Set(context.capabilities);
  for (const capability of skillListItems(sections.get("Capabilities") ?? []))
    if (!held.has(capability)) return "skill_capability_not_granted";
  return undefined;
}

/**
 * The checks that need no stored state. A model proposal may only name an actor-writable path in
 * the grammar, and a summary only of its own session; an operator may name any path. Both are
 * bounded in size. A model may also create or patch a skill, but only with its turn's validation
 * context, and only once `skillRefusal` passes it (issue 500); a `document.write` call carries no
 * such context, so a governed path stays `write_class_refused` for it. The database guard (0037)
 * refuses the same write classes again.
 */
export function operationRefusal(
  operation: DocumentOperation,
  proposer:
    | { readonly kind: "operator" }
    | {
        readonly kind: "model";
        readonly sessionId: string;
        readonly skill?: SkillValidationContext;
      },
): DocumentRefusalCode | undefined {
  const resolved = resolveDocumentPath(operation.path);
  if (resolved === undefined) return "document_path_invalid";
  // Consolidation summaries have their own system-owned adoption route.
  if (resolved.kind === "summary") return "write_class_refused";
  const skill =
    proposer.kind === "model" && resolved.kind === "skill" && operation.op !== "archive"
      ? proposer.skill
      : undefined;
  if (proposer.kind === "model") {
    if (resolved.writeClass !== "actor_writable" && skill === undefined)
      return "write_class_refused";
    if (resolved.sessionId !== null && resolved.sessionId !== proposer.sessionId)
      return "document_scope_refused";
  }
  if ("content" in operation && encoder.encode(operation.content).length > MAX_DOCUMENT_OCTETS)
    return "document_too_large";
  if (skill !== undefined && "content" in operation) return skillRefusal(operation.content, skill);
  return undefined;
}

/** Reads only the separately framed, admitted personality part of an assembled prompt. */
export function promptCommunicationStyle(prompt: string): string | undefined {
  try {
    const value: unknown = JSON.parse(prompt.split("\n", 1)[0] ?? "");
    if (
      typeof value !== "object" ||
      value === null ||
      !("untrusted" in value) ||
      !Array.isArray(value.untrusted)
    )
      return undefined;
    for (const part of value.untrusted) {
      if (
        typeof part?.source === "string" &&
        part.source.startsWith("personality/communication-style:") &&
        typeof part.text === "string" &&
        part.text.startsWith("Communication style: ")
      )
        return part.text.slice("Communication style: ".length);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** The two questions that ask a resident for a plan or its outcome, optionally by subject. */
export function planQuestion(input: string) {
  const text = input.trim().replace(/\?$/u, "").trim().toLowerCase();
  const next = /^what(?: is|['’]s) coming up(?: for (.+))?$/u.exec(text);
  if (next) return { upcoming: true, subject: next[1] };
  const past = /^how did (.+) go$/u.exec(text);
  if (past) return { upcoming: false, subject: past[1] === "it" ? undefined : past[1] };
  return undefined;
}
