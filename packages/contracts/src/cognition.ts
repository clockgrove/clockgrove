import { type BrowserScope, decodeBrowserScope } from "./browser-protocol.js";
import { decodeBeliefRevised, type RelationshipRevisedPayload } from "./cognitive-events.js";
import type { GraphEvidenceStep } from "./graph/index.js";
import { type CommandId, decodeOpaqueId, type EventId, type ObjectId } from "./ids.js";
import type { BoundPolicyEvaluation, CompiledPolicyProposal } from "./learning.js";
import {
  array,
  ContractDecodeError,
  exactKeys,
  freeze,
  literal,
  nonNegativeInteger,
  record,
  string,
} from "./validation.js";

/**
 * Governed actor documents and context manifests (Wave 5 §5.3, §9, RW-0505;
 * `docs/protocols/context-assembly.md`). A document is a logical Markdown resource of one actor
 * with a stable ID and immutable versions; its path fixes its kind and its kind fixes its write
 * class, so a path a model returns can never select a protected target.
 */
export const DOCUMENT_KINDS = [
  "identity",
  "policy",
  "goals",
  "skill",
  "working_context",
  "session_summary",
  "summary",
  "field-guide",
] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];
export const WRITE_CLASSES = ["protected", "governed", "actor_writable"] as const;
export type WriteClass = (typeof WRITE_CLASSES)[number];
export const DOCUMENT_WRITE_CLASS: Readonly<Record<DocumentKind, WriteClass>> = freeze({
  identity: "protected",
  policy: "protected",
  goals: "governed",
  skill: "governed",
  working_context: "actor_writable",
  session_summary: "actor_writable",
  summary: "governed",
  "field-guide": "governed",
});

/** Decisions (issue 17 defaults): the bounds migration 0037 also holds. */
export const MAX_DOCUMENT_OCTETS = 8192;
/** The owner-decided bound for cited consolidation summaries (issue 553), in UTF-8 bytes. */
export const MAX_SUMMARY_OCTETS = 4096;
/** Issue 554 owner decisions: field-guide byte and immutable-edition bounds. */
export const MAX_FIELD_GUIDE_OCTETS = 8192;
export const MAX_FIELD_GUIDE_VERSIONS = 100;
export const MAX_CHANGE_SET_OPERATIONS = 8;
export const MAX_ACTOR_DOCUMENTS = 256;
export const MAX_DOCUMENT_VERSIONS = 1000;

/** The stated retention policy: every version is kept for the world's life, within these bounds. */
export const DOCUMENT_RETENTION = {
  policy: "world_lifetime",
  maxVersions: MAX_DOCUMENT_VERSIONS,
  maxDocumentBytes: MAX_DOCUMENT_OCTETS,
  maxDocuments: MAX_ACTOR_DOCUMENTS,
} as const;

export interface DocumentPath {
  readonly path: string;
  readonly kind: DocumentKind;
  readonly writeClass: WriteClass;
  /** The session a summary belongs to. */
  readonly sessionId: string | null;
}

const FIXED_PATHS: Readonly<Record<string, DocumentKind>> = {
  "identity.md": "identity",
  "policy.md": "policy",
  "goals.md": "goals",
  "working-context.md": "working_context",
};
const SUMMARY_PATH = /^sessions\/([A-Za-z0-9._:-]{1,255})\/summary\.md$/;
/** An actor-authored skill (issue 500): `skills/<name>/SKILL.md`, the name `[a-z0-9-]{1,64}`. */
const CONSOLIDATION_SUMMARY_PATH = /^summaries\/[a-z0-9-]{1,64}\.md$/;
const SKILL_PATH = /^skills\/[a-z0-9-]{1,64}\/SKILL\.md$/;

/** Reads each `## ` section of a governed skill. The first of a repeated heading wins. */
export function skillSections(content: string): ReadonlyMap<string, readonly string[]> {
  const sections = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of content.split(/\r?\n/)) {
    if (line.startsWith("## ")) {
      const heading = line.slice(3).trim();
      current = sections.has(heading) ? undefined : [];
      if (current !== undefined) sections.set(heading, current);
    } else current?.push(line);
  }
  return sections;
}

/** Reads the `- item` and `* item` lists used by a skill's Evidence and Capabilities sections. */
export function skillListItems(lines: readonly string[]): string[] {
  return lines
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- ") || line.startsWith("* "))
    .map((line) => line.slice(2).trim());
}

/**
 * The document a logical path names, or undefined when the path is outside the closed grammar.
 * Nothing is normalised: `./policy.md`, `Policy.md` and `../x/policy.md` are not paths.
 */
export function resolveDocumentPath(path: string): DocumentPath | undefined {
  const fixed = Object.hasOwn(FIXED_PATHS, path) ? FIXED_PATHS[path] : undefined;
  if (fixed !== undefined)
    return freeze({ path, kind: fixed, writeClass: DOCUMENT_WRITE_CLASS[fixed], sessionId: null });
  if (/^field-guides\/[a-z0-9-]{1,64}\.md$/.test(path))
    return freeze({ path, kind: "field-guide", writeClass: "governed", sessionId: null });
  if (CONSOLIDATION_SUMMARY_PATH.test(path))
    return freeze({ path, kind: "summary", writeClass: "governed", sessionId: null });
  if (SKILL_PATH.test(path))
    return freeze({ path, kind: "skill", writeClass: DOCUMENT_WRITE_CLASS.skill, sessionId: null });
  const summary = SUMMARY_PATH.exec(path);
  const sessionId = summary?.[1];
  if (sessionId === undefined || sessionId === "." || sessionId === "..") return undefined;
  return freeze({ path, kind: "session_summary", writeClass: "actor_writable", sessionId });
}

export type DocumentOperation =
  | { readonly op: "create"; readonly path: string; readonly content: string }
  | {
      readonly op: "patch";
      readonly path: string;
      readonly expectedVersion: number;
      readonly content: string;
    }
  | { readonly op: "archive"; readonly path: string; readonly expectedVersion: number };

export const DOCUMENT_REFUSAL_CODES = [
  "document_path_invalid",
  "write_class_refused",
  "document_scope_refused",
  "document_exists",
  "document_not_found",
  "document_archived",
  "version_conflict",
  "document_too_large",
  "change_set_too_large",
  "document_limit_reached",
  "version_limit_reached",
  "change_set_reused",
  // A model's skill proposal that fails its deterministic validation (issue 500).
  "skill_section_missing",
  "skill_citation_refused",
  "skill_capability_not_granted",
] as const;
export type DocumentRefusalCode = (typeof DOCUMENT_REFUSAL_CODES)[number];

/** The runtime derives initial goal change IDs inside this namespace. */
export const PACK_GOALS_CHANGE_PREFIX = "pack-goals:";

/** An operator change set over one actor's documents, all or nothing. */
export type DocumentChangeRequest = {
  readonly scope: BrowserScope;
  readonly actorId: ObjectId;
} & (
  | { readonly initialize: "pack-goals" }
  | { readonly changeSetId: string; readonly operations: readonly DocumentOperation[] }
);

export interface DocumentVersionRef {
  readonly documentId: string;
  readonly path: string;
  readonly version: number;
  readonly state: "active" | "archived";
  readonly sourceHash: string;
}

export interface DocumentChangeReceipt {
  readonly changeSetId: string;
  readonly status: "committed";
  readonly documents: readonly DocumentVersionRef[];
}

export interface DocumentReadRequest {
  readonly scope: BrowserScope;
  readonly actorId: ObjectId;
  readonly path: string;
  /** From the wire key `documentVersion`; omitted reads the head. */
  readonly version?: number;
}

export interface DocumentVersionView extends DocumentVersionRef {
  readonly actorId: string;
  readonly kind: DocumentKind;
  readonly writeClass: WriteClass;
  readonly byteLength: number;
  readonly content: string;
  readonly changeSetId: string;
  readonly proposer: "operator" | "model";
  readonly principalId: string;
  readonly runId: string | null;
  readonly createdAt: string;
  readonly retention: typeof DOCUMENT_RETENTION;
}

/** Where a manifest entry sits in the prompt; `null` for an excluded candidate. */
export const CONTEXT_SECTIONS = ["protected", "governed", "untrusted"] as const;
export type ContextSection = (typeof CONTEXT_SECTIONS)[number];
export const CONTEXT_EXCLUSION_RULES = [
  "other_session_private",
  "document_archived",
  "token_budget",
  "retrieval_unavailable",
  "vector_unavailable",
  "selection_recorded",
  "not_selected",
  "disclosure_withheld",
  "scope_empty",
  "scope_policy",
] as const;
export type ContextExclusionRule = (typeof CONTEXT_EXCLUSION_RULES)[number];

/**
 * What a manifest entry cites: a document version, a message of the session, the turn's input, one
 * of the actor's own belief revisions or `direct` episodes found by search (issue 486), or the
 * search itself when it was unavailable (`retrieval_unavailable`).
 */
export const CONTEXT_SOURCE_KINDS = [
  "document",
  "message",
  "input",
  "belief",
  "episode",
  "source",
  "retrieval",
  "personality",
] as const;
export type ContextSourceKind = (typeof CONTEXT_SOURCE_KINDS)[number];

/** A retrieved item's lexical score, relationship tie-break and place from 1. */
export interface ContextRankFeatures {
  /** New cosine scores use decimal text. Existing canonical manifests can hold these three integers. */
  readonly semantic?: string | -1 | 0 | 1;
  readonly score: number;
  /** Familiarity plus affection, in basis points. Zero when no visible relationship applies. */
  readonly relationship: number;
  readonly position: number;
}

/**
 * One candidate source of a turn's context: what it was (a document version, a message of the
 * session, or the turn's input), the metadata its authorization decision read, and the decision.
 */
export interface ContextManifestEntry {
  readonly source: ContextSourceKind;
  /** A document's stable ID, a message ID, a belief ID or an episode ID. */
  readonly sourceId: string;
  /** A document version, a message's sequence in its session, or a belief's revision. */
  readonly version: number;
  /** A document path, a message's role, or a retrieved item's kind. */
  readonly label: string;
  readonly scope: "actor" | "session" | "relationship" | "space" | "neighbourhood" | "world";
  readonly chunkOrdinal?: number;
  /** Lexical index format recorded for a paged retrieval candidate. */
  readonly indexVersion?: number;
  readonly writeClass: WriteClass | null;
  readonly sessionId: string | null;
  readonly state: "active" | "archived";
  /** Hash of an authorized candidate's text when available. */
  readonly sourceHash: string | null;
  readonly tokens: number;
  readonly decision: "included" | "excluded";
  readonly rule: ContextExclusionRule | null;
  readonly section: ContextSection | null;
  readonly trust: "trusted" | "untrusted";
  /** Position in the prompt from 1; `null` when excluded. */
  readonly promptOrder: number | null;
  /** Only on a retrieved `belief` or `episode`: absent on every other source, so they hash as before. */
  readonly rank?: ContextRankFeatures;
  /** The first matching disclosure rule, only for a `disclosure_withheld` memory. */
  readonly policyRule?: string;
}

export interface ContextManifest {
  readonly runId: string;
  readonly sessionId: string;
  readonly actorId: string;
  readonly inputMessageId: string;
  /** The session's message count the turn read. */
  readonly inputRevision: number;
  readonly tokenBudget: number;
  readonly tokensUsed: number;
  readonly manifestHash: string;
  readonly entries: readonly ContextManifestEntry[];
}

export interface ContextInspectRequest {
  readonly scope: BrowserScope;
  readonly entry:
    | { readonly runId: string }
    | { readonly sessionId: string; readonly turn: number };
}

/**
 * A turn's manifest and, for an inspector who may read its sources, the same context assembled
 * again from the recorded inputs. `reassembledHash` equals `manifestHash` when it reproduces.
 */
export interface ContextInspection {
  readonly manifest: ContextManifest;
  readonly reassembledHash: string | null;
}

const SCOPE_KEYS = ["version", "tenantId", "worldId", "timelineId", "spaceId"] as const;
const encoder = new TextEncoder();

function scoped(value: unknown, path: string, required: readonly string[], optional: string[]) {
  const v = record(value, path);
  exactKeys(v, [...SCOPE_KEYS, ...required], optional, path);
  if (v.version !== 1) throw new ContractDecodeError(`${path}.version`, "expected 1");
  const { tenantId, worldId, timelineId, spaceId } = v;
  return { v, scope: decodeBrowserScope({ tenantId, worldId, timelineId, spaceId }) };
}

function boundedId(value: unknown, path: string, octets = 128): string {
  const id = string(value, path);
  if (id === "" || id.trim() !== id || encoder.encode(id).length > octets)
    throw new ContractDecodeError(path, "ID length out of range");
  return id;
}

function version(value: unknown, path: string): number {
  const n = nonNegativeInteger(value, path);
  if (n < 1 || n > MAX_DOCUMENT_VERSIONS)
    throw new ContractDecodeError(path, "version out of range");
  return n;
}

/** Paths and contents are decoded as text; the grammar and size are change-set refusals. */
function operation(value: unknown, path: string): DocumentOperation {
  const v = record(value, path);
  const op = literal(v.op, ["create", "patch", "archive"] as const, `${path}.op`);
  const target = string(v.path, `${path}.path`);
  if (encoder.encode(target).length > 512)
    throw new ContractDecodeError(`${path}.path`, "too long");
  if (op === "create") {
    exactKeys(v, ["op", "path", "content"], [], path);
    return freeze({ op, path: target, content: string(v.content, `${path}.content`) });
  }
  if (op === "patch") {
    exactKeys(v, ["op", "path", "expectedVersion", "content"], [], path);
    return freeze({
      op,
      path: target,
      expectedVersion: version(v.expectedVersion, `${path}.expectedVersion`),
      content: string(v.content, `${path}.content`),
    });
  }
  exactKeys(v, ["op", "path", "expectedVersion"], [], path);
  return freeze({
    op,
    path: target,
    expectedVersion: version(v.expectedVersion, `${path}.expectedVersion`),
  });
}

export function decodeDocumentChangeRequest(value: unknown): DocumentChangeRequest {
  const path = "changeDocuments";
  if (Object.hasOwn(record(value, path), "initialize")) {
    const { v, scope } = scoped(value, path, ["actorId", "initialize"], []);
    return freeze({
      scope,
      actorId: decodeOpaqueId(v.actorId, "ObjectId", `${path}.actorId`),
      initialize: literal(v.initialize, ["pack-goals"] as const, `${path}.initialize`),
    });
  }
  const { v, scope } = scoped(value, path, ["actorId", "changeSetId", "operations"], []);
  const changeSetId = boundedId(v.changeSetId, `${path}.changeSetId`);
  if (changeSetId.startsWith(PACK_GOALS_CHANGE_PREFIX))
    throw new ContractDecodeError(`${path}.changeSetId`, "reserved for pack goal initialization");
  const raw = v.operations;
  if (!Array.isArray(raw) || raw.length < 1)
    throw new ContractDecodeError(`${path}.operations`, "at least one operation");
  // Past the limit is a recorded refusal, not a malformed request; still bound what is decoded.
  if (raw.length > 64) throw new ContractDecodeError(`${path}.operations`, "too many operations");
  return freeze({
    scope,
    actorId: decodeOpaqueId(v.actorId, "ObjectId", `${path}.actorId`),
    changeSetId,
    operations: freeze(array(raw, `${path}.operations`, operation)),
  });
}

export function decodeDocumentReadRequest(value: unknown): DocumentReadRequest {
  const path = "readDocument";
  const { v, scope } = scoped(value, path, ["actorId", "path"], ["documentVersion"]);
  return freeze({
    scope,
    actorId: decodeOpaqueId(v.actorId, "ObjectId", `${path}.actorId`),
    path: boundedId(v.path, `${path}.path`, 512),
    ...(v.documentVersion === undefined
      ? {}
      : { version: version(v.documentVersion, `${path}.documentVersion`) }),
  });
}

/**
 * An operator's mute of an actor (`sessionId: null`) or of one conversation of it, under
 * `runtime:actor-govern` (issue 374, G8). `muted: false` lifts it. While it holds, the actor or
 * conversation starts no turn, delivery or effect.
 */
export interface ActorMuteRequest {
  readonly scope: BrowserScope;
  readonly actorId: ObjectId;
  readonly sessionId: string | null;
  readonly muted: boolean;
}

/** The mute as it now stands: its version counts every change, and names who made the last. */
export interface ActorMuteView {
  readonly actorId: string;
  readonly sessionId: string | null;
  readonly muted: boolean;
  readonly version: number;
  readonly changedBy: string;
  readonly changedAt: string;
}

export function decodeActorMuteRequest(value: unknown): ActorMuteRequest {
  const path = "muteActor";
  const { v, scope } = scoped(value, path, ["actorId", "sessionId", "muted"], []);
  if (typeof v.muted !== "boolean") throw new ContractDecodeError(`${path}.muted`, "boolean");
  return freeze({
    scope,
    actorId: decodeOpaqueId(v.actorId, "ObjectId", `${path}.actorId`),
    sessionId: v.sessionId === null ? null : boundedId(v.sessionId, `${path}.sessionId`, 1024),
    muted: v.muted,
  });
}

/** Exactly one entry: `runId`, or `sessionId` with `turn`. */
export function decodeContextInspectRequest(value: unknown): ContextInspectRequest {
  const path = "inspectContext";
  const { v, scope } = scoped(value, path, [], ["runId", "sessionId", "turn"]);
  const shape = ["runId", "sessionId", "turn"].filter((key) => v[key] !== undefined).join(",");
  if (shape === "runId")
    return freeze({ scope, entry: freeze({ runId: boundedId(v.runId, `${path}.runId`, 1024) }) });
  if (shape === "sessionId,turn") {
    const turn = nonNegativeInteger(v.turn, `${path}.turn`);
    if (turn < 1 || turn > 500) throw new ContractDecodeError(`${path}.turn`, "turn out of range");
    return freeze({
      scope,
      entry: freeze({ sessionId: boundedId(v.sessionId, `${path}.sessionId`, 1024), turn }),
    });
  }
  throw new ContractDecodeError(path, "exactly one entry required");
}

/**
 * The most belief revisions one decision-cognition page holds: the decision-input bound, the 64
 * learned entries a routine decision reads per actor (`packages/kernel/docs/utility-decisions.md`).
 */
export const DECISION_COGNITION_PAGE_SIZE = 64;

/**
 * One routine decision's cognition chain (issue 499), by its command and its index among the
 * command's retained routine drafts, the causal inspector's draft index; or, by `eventId`, the one belief an
 * act on a belief (`belief.acted`) was done on. `page` is 0-based.
 */
export type DecisionCognitionRequest = Readonly<{ scope: BrowserScope; page: number }> &
  (
    | Readonly<{ commandId: CommandId; draftIndex: number; runId?: never; eventId?: never }>
    | Readonly<{ runId: string; commandId?: never; draftIndex?: never; eventId?: never }>
    | Readonly<{ eventId: EventId; commandId?: never; draftIndex?: never; runId?: never }>
  );

export interface DecisionCognitionPolicy {
  readonly evaluationId: string;
  readonly runId: string;
  readonly evaluation: BoundPolicyEvaluation;
  readonly binding: Readonly<{ bindingId: string; version: number }>;
  readonly artifactHash: string;
  readonly skill: Readonly<{ documentId: string; version: number; sourceHash: string }>;
  readonly action?: CompiledPolicyProposal;
}

/** A world event a perception came from, by its ID and the world revision it was perceived at. */
export interface DecisionCognitionWorldEvent {
  readonly eventId: string;
  readonly eventType: string;
  readonly revision: number;
}

export interface DecisionCognitionPerception {
  readonly perceptionId: string;
  readonly schemaVersion: number;
  readonly simulationTime: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly source: DecisionCognitionWorldEvent;
}

export interface DecisionCognitionEpisode {
  readonly accessibility?: "inaccessible";
  readonly episodeId: string;
  readonly schemaVersion: number;
  readonly simulationTime: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly perceptions: readonly DecisionCognitionPerception[];
}

/**
 * One belief revision on the chain, by event ID and revision number, with its full payload and the
 * one episode that caused it. `read` is true for the revision the decision read, false for an
 * earlier one the walk reached through `previousRevisionId`.
 */
export interface DecisionCognitionRevision {
  readonly ref: string;
  readonly read: boolean;
  readonly beliefId: string;
  readonly revision: number;
  readonly eventId: string;
  readonly schemaVersion: number;
  readonly previousRevisionId: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly episode: DecisionCognitionEpisode;
}

/**
 * A page of the chain under `private_cognition`, or `withheld`, which holds nothing more: no ID,
 * payload or count.
 */
export type DecisionCognitionView =
  | {
      readonly version: 1;
      readonly status: "available";
      readonly privacyClass: "private_cognition";
      readonly commandId?: CommandId;
      readonly draftIndex?: number;
      readonly runId?: string;
      readonly eventId?: EventId;
      readonly policy?: DecisionCognitionPolicy;
      readonly objectId: string;
      readonly page: number;
      readonly pageSize: typeof DECISION_COGNITION_PAGE_SIZE;
      readonly nextPage: number | null;
      readonly revisions: readonly DecisionCognitionRevision[];
    }
  | { readonly version: 1; readonly status: "withheld" };

/** A draft index or page past this is refused as malformed rather than read. */
const MAX_DECISION_COGNITION_INDEX = 2_147_483_647;

export function decodeDecisionCognitionRequest(value: unknown): DecisionCognitionRequest {
  const path = "decisionCognition";
  const raw = record(value, path);
  const byRun = raw.runId !== undefined;
  const byEvent = !byRun && raw.eventId !== undefined;
  const { v, scope } = scoped(
    value,
    path,
    byRun ? ["runId"] : byEvent ? ["eventId"] : ["commandId", "draftIndex"],
    ["page"],
  );
  const bounded = (input: unknown, at: string) => {
    const n = nonNegativeInteger(input, at);
    if (n > MAX_DECISION_COGNITION_INDEX) throw new ContractDecodeError(at, "out of range");
    return n;
  };
  if (byRun)
    return freeze({
      scope,
      runId: decodeOpaqueId(v.runId, "RunId", `${path}.runId`),
      page: v.page === undefined ? 0 : bounded(v.page, `${path}.page`),
    });
  if (byEvent)
    return freeze({
      scope,
      eventId: decodeOpaqueId(v.eventId, "EventId", `${path}.eventId`),
      page: v.page === undefined ? 0 : bounded(v.page, `${path}.page`),
    });
  return freeze({
    scope,
    commandId: decodeOpaqueId(v.commandId, "CommandId", `${path}.commandId`),
    draftIndex: bounded(v.draftIndex, `${path}.draftIndex`),
    page: v.page === undefined ? 0 : bounded(v.page, `${path}.page`),
  });
}

/** Issue 558 fixes one household page at 64 edges, across public and private ties. */
export const ACTOR_HOUSEHOLD_PAGE_SIZE = 64;
/** The graph's stored edge-ID byte limit, including the source event's ordinal. */
const HOUSEHOLD_EDGE_ID_MAX_BYTES = 1100;
const HOUSEHOLD_EDGE_KINDS = ["objective", "subjective"] as const;

export interface ActorHouseholdCursor {
  readonly kind: (typeof HOUSEHOLD_EDGE_KINDS)[number];
  readonly edgeId: string;
}

export interface ActorHouseholdRequest {
  readonly scope: BrowserScope;
  readonly actorId: ObjectId;
  readonly after?: ActorHouseholdCursor;
}

export type ActorHouseholdEdge =
  | {
      readonly kind: "objective";
      readonly edgeId: string;
      readonly type: "parent-of" | "member-of";
      readonly from: string;
      readonly to: string;
      readonly evidence: GraphEvidenceStep;
    }
  | {
      readonly kind: "subjective";
      readonly edgeId: string;
      readonly revisionEventId: string;
      readonly observedDeathRevisionEventId?: string;
      readonly relationship: RelationshipRevisedPayload;
    };

export interface ActorHouseholdView {
  readonly version: 1;
  readonly actorId: ObjectId;
  readonly subjective: "visible" | "withheld";
  readonly pageSize: typeof ACTOR_HOUSEHOLD_PAGE_SIZE;
  readonly next: ActorHouseholdCursor | null;
  readonly edges: readonly ActorHouseholdEdge[];
}

export function decodeActorHouseholdRequest(value: unknown): ActorHouseholdRequest {
  const path = "actorHousehold";
  const { v, scope } = scoped(value, path, ["actorId"], ["after"]);
  const actorId = decodeOpaqueId(v.actorId, "ObjectId", `${path}.actorId`);
  if (v.after === undefined) return freeze({ scope, actorId });
  const after = record(v.after, `${path}.after`);
  exactKeys(after, ["kind", "edgeId"], [], `${path}.after`);
  const edgeId = decodeOpaqueId(after.edgeId, "EdgeId", `${path}.after.edgeId`);
  if (new TextEncoder().encode(edgeId).length > HOUSEHOLD_EDGE_ID_MAX_BYTES)
    throw new ContractDecodeError(`${path}.after.edgeId`, "ID length out of range");
  return freeze({
    scope,
    actorId,
    after: freeze({
      kind: literal(after.kind, HOUSEHOLD_EDGE_KINDS, `${path}.after.kind`),
      edgeId,
    }),
  });
}

export interface ResidentBeliefsRequest {
  readonly scope: BrowserScope;
  readonly actorId: ObjectId;
}

export function decodeResidentBeliefsRequest(value: unknown): ResidentBeliefsRequest {
  const { v, scope } = scoped(value, "residentBeliefs", ["actorId"], []);
  return freeze({ scope, actorId: decodeOpaqueId(v.actorId, "ObjectId") });
}

export type ResidentBeliefs = ReturnType<typeof decodeResidentBeliefs>;
export function decodeResidentBeliefs(value: unknown) {
  const path = "residentBeliefs";
  const { v, scope } = scoped(value, path, ["actorId", "beliefs", "regard"], []);
  const actorId = decodeOpaqueId(v.actorId, "ObjectId");
  return freeze({
    version: 1 as const,
    ...scope,
    actorId,
    beliefs: array(v.beliefs, "beliefs", (item, p) => {
      const b = record(item, p);
      exactKeys(b, ["revision", "words", "perceptions"], [], p);
      const revision = decodeBeliefRevised(b.revision, p + ".revision");
      if (revision.provenance.ownerActorId !== actorId)
        throw new ContractDecodeError(p, "wrong resident");
      return {
        revision,
        words: string(b.words, p + ".words"),
        perceptions: array(b.perceptions, p + ".perceptions", (item, key) => {
          const source = record(item, key);
          exactKeys(source, ["eventId", "eventType", "modality"], [], key);
          return {
            eventId: string(source.eventId, key),
            eventType: string(source.eventType, key),
            modality: string(source.modality, key),
          };
        }),
      };
    }),
    regard: array(v.regard, "regard", (item, p) => {
      const r = record(item, p);
      exactKeys(
        r,
        [
          "personId",
          "name",
          "trust",
          "affection",
          "fear",
          "familiarity",
          "distrust",
          "response",
          "wrongs",
          "kindnesses",
        ],
        [],
        p,
      );
      return {
        personId: string(r.personId, p),
        name: string(r.name, p),
        trust: nonNegativeInteger(r.trust, p),
        affection: nonNegativeInteger(r.affection, p),
        fear: nonNegativeInteger(r.fear, p),
        familiarity: nonNegativeInteger(r.familiarity, p),
        distrust: nonNegativeInteger(r.distrust, p),
        response: literal(r.response, ["welcome", "question", "avoid", "refuse"] as const, p),
        wrongs: array(r.wrongs, p, string),
        kindnesses: array(r.kindnesses, p, string),
      };
    }),
  });
}
