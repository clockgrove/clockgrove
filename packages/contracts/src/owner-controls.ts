import type { BrowserScope } from "./browser-protocol.js";
import {
  array,
  ContractDecodeError,
  literal,
  nonNegativeInteger,
  record,
  string,
} from "./validation.js";

/**
 * The owner controls a client calls beside runs: effect approvals (`POST /v1/runtime/effects/*`)
 * and MCP access grants (`POST /v1/runtime/mcp/*`). Each request is a JSON object holding the
 * browser scope and the fields below; identity comes only from the bearer session. A refusal
 * answers `{ "error": <closed code> }` (`effect_control_refused`, `authentication_refused`, ...).
 */

function text(value: unknown, path: string): string {
  return string(value, path);
}
function nullableText(value: unknown, path: string): string | null {
  return value === null ? null : string(value, path);
}
function bool(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") throw new ContractDecodeError(path, "expected a boolean");
  return value;
}
function object(value: unknown, path: string): Readonly<Record<string, unknown>> {
  return Object.freeze({ ...record(value, path) });
}
function texts(value: unknown, path: string): readonly string[] {
  return array(value, path, text);
}

// Effect approvals ---------------------------------------------------------------------------

/** The actions under `/v1/runtime/effects/`. */
export const EFFECT_CONTROL_ROUTES = [
  "approvals",
  "approval",
  "decide",
  "revoke",
  "uncertain",
  "retry",
  "resolve",
] as const;
export type EffectControlRoute = (typeof EFFECT_CONTROL_ROUTES)[number];

export const EFFECT_APPROVAL_STATES = [
  "pending",
  "approved",
  "denied",
  "revoked",
  "expired",
  "consumed",
] as const;
export type EffectApprovalState = (typeof EFFECT_APPROVAL_STATES)[number];
export const EFFECT_APPROVAL_DECISIONS = ["approved", "denied"] as const;
export type EffectApprovalDecision = (typeof EFFECT_APPROVAL_DECISIONS)[number];
export const EFFECT_RESOLUTION_DISPOSITIONS = ["done", "failed"] as const;
export type EffectResolutionDisposition = (typeof EFFECT_RESOLUTION_DISPOSITIONS)[number];

/** `approvals` and `uncertain`: a session's own, or every one the caller may see without it. */
export interface EffectListRequest extends BrowserScope {
  readonly sessionId?: string;
}
/** `approval` and `revoke`. */
export interface EffectApprovalTarget extends BrowserScope {
  readonly approvalId: string;
}
/** `decide`. */
export interface EffectDecisionRequest extends EffectApprovalTarget {
  readonly decision: EffectApprovalDecision;
}
/** `retry` (operator only). */
export interface EffectRetryRequest extends BrowserScope {
  readonly effectId: string;
}
/** `resolve` (operator only): the operator's account of an uncertain write's attempt. */
export interface EffectResolveRequest extends EffectRetryRequest {
  readonly attemptId: string;
  readonly disposition: EffectResolutionDisposition;
}

/** A recorded approval of one capability call, as `approval`, `decide` and `revoke` answer it. */
export interface EffectApproval {
  readonly tenantId: string;
  readonly worldId: string;
  readonly timelineId: string;
  readonly spaceId: string;
  readonly approvalId: string;
  readonly effectId: string;
  readonly principalId: string;
  readonly approverPrincipalId: string;
  readonly argumentsHash: string;
  readonly effectHash: string;
  readonly argumentsArtifactId: string | null;
  readonly expirySeconds: number;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly state: EffectApprovalState;
  readonly decision: EffectApprovalDecision | null;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly revokedBy: string | null;
  readonly revokedAt: string | null;
  readonly consumedBy: string | null;
  readonly consumedAt: string | null;
}
/** An approval with the capability it calls and its verified arguments (bounded JSON). */
export interface EffectApprovalPreview {
  readonly approval: EffectApproval;
  readonly capability?: string;
  readonly arguments: unknown;
}
/** The answer to `approvals`: at most 100, newest first. */
export interface EffectApprovalsAnswer {
  readonly approvals: readonly EffectApprovalPreview[];
}
/** A write whose outcome is unknown, awaiting an operator's `retry` or `resolve`. */
export interface UncertainEffect {
  readonly effectId: string;
  readonly callId: string;
  readonly principalId: string;
  readonly attemptId: string;
  readonly outcomeCode: string;
  readonly completedAt: string;
  readonly retryAllowed: boolean;
}
/** The answer to `uncertain`: at most 100, oldest first. */
export interface UncertainEffectsAnswer {
  readonly uncertain: readonly UncertainEffect[];
}
/** The answer to `resolve`. */
export interface EffectResolution {
  readonly tenantId: string;
  readonly worldId: string;
  readonly timelineId: string;
  readonly spaceId: string;
  readonly effectId: string;
  readonly attemptId: string;
  readonly resolvedBy: string;
  readonly disposition: EffectResolutionDisposition;
  readonly resolvedAt: string;
}

export function decodeEffectApproval(value: unknown, path = "effectApproval"): EffectApproval {
  const v = record(value, path);
  const at = (key: string) => `${path}.${key}`;
  return Object.freeze({
    tenantId: text(v.tenantId, at("tenantId")),
    worldId: text(v.worldId, at("worldId")),
    timelineId: text(v.timelineId, at("timelineId")),
    spaceId: text(v.spaceId, at("spaceId")),
    approvalId: text(v.approvalId, at("approvalId")),
    effectId: text(v.effectId, at("effectId")),
    principalId: text(v.principalId, at("principalId")),
    approverPrincipalId: text(v.approverPrincipalId, at("approverPrincipalId")),
    argumentsHash: text(v.argumentsHash, at("argumentsHash")),
    effectHash: text(v.effectHash, at("effectHash")),
    argumentsArtifactId: nullableText(v.argumentsArtifactId, at("argumentsArtifactId")),
    expirySeconds: nonNegativeInteger(v.expirySeconds, at("expirySeconds")),
    createdAt: text(v.createdAt, at("createdAt")),
    expiresAt: text(v.expiresAt, at("expiresAt")),
    state: literal(v.state, EFFECT_APPROVAL_STATES, at("state")),
    decision:
      v.decision === null ? null : literal(v.decision, EFFECT_APPROVAL_DECISIONS, at("decision")),
    decidedBy: nullableText(v.decidedBy, at("decidedBy")),
    decidedAt: nullableText(v.decidedAt, at("decidedAt")),
    revokedBy: nullableText(v.revokedBy, at("revokedBy")),
    revokedAt: nullableText(v.revokedAt, at("revokedAt")),
    consumedBy: nullableText(v.consumedBy, at("consumedBy")),
    consumedAt: nullableText(v.consumedAt, at("consumedAt")),
  });
}

export function decodeEffectApprovalPreview(
  value: unknown,
  path = "effectApprovalPreview",
): EffectApprovalPreview {
  const v = record(value, path);
  if (!("arguments" in v)) throw new ContractDecodeError(`${path}.arguments`, "missing field");
  return Object.freeze({
    approval: decodeEffectApproval(v.approval, `${path}.approval`),
    ...(v.capability === undefined || v.capability === null
      ? {}
      : { capability: text(v.capability, `${path}.capability`) }),
    arguments: v.arguments,
  });
}

export function decodeEffectApprovalsAnswer(value: unknown): EffectApprovalsAnswer {
  const v = record(value, "effectApprovals");
  return Object.freeze({
    approvals: array(v.approvals, "effectApprovals.approvals", decodeEffectApprovalPreview),
  });
}

export function decodeUncertainEffectsAnswer(value: unknown): UncertainEffectsAnswer {
  const v = record(value, "uncertainEffects");
  return Object.freeze({
    uncertain: array(v.uncertain, "uncertainEffects.uncertain", (item, path) => {
      const u = record(item, path);
      return Object.freeze({
        effectId: text(u.effectId, `${path}.effectId`),
        callId: text(u.callId, `${path}.callId`),
        principalId: text(u.principalId, `${path}.principalId`),
        attemptId: text(u.attemptId, `${path}.attemptId`),
        outcomeCode: text(u.outcomeCode, `${path}.outcomeCode`),
        completedAt: text(u.completedAt, `${path}.completedAt`),
        retryAllowed: bool(u.retryAllowed, `${path}.retryAllowed`),
      });
    }),
  });
}

export function decodeEffectResolution(value: unknown): EffectResolution {
  const path = "effectResolution";
  const v = record(value, path);
  const at = (key: string) => `${path}.${key}`;
  return Object.freeze({
    tenantId: text(v.tenantId, at("tenantId")),
    worldId: text(v.worldId, at("worldId")),
    timelineId: text(v.timelineId, at("timelineId")),
    spaceId: text(v.spaceId, at("spaceId")),
    effectId: text(v.effectId, at("effectId")),
    attemptId: text(v.attemptId, at("attemptId")),
    resolvedBy: text(v.resolvedBy, at("resolvedBy")),
    disposition: literal(v.disposition, EFFECT_RESOLUTION_DISPOSITIONS, at("disposition")),
    resolvedAt: text(v.resolvedAt, at("resolvedAt")),
  });
}

// MCP access grants --------------------------------------------------------------------------

/** The actions under `/v1/runtime/mcp/`; each needs the `runtime:mcp-install` grant. */
export const MCP_ROUTES = [
  "list",
  "connect",
  "connect-static",
  "oauth-begin",
  "oauth-callback",
  "review",
  "bind",
  "refresh",
  "revoke",
] as const;
export type McpRoute = (typeof MCP_ROUTES)[number];

export const MCP_EFFECT_CLASSES = [
  "read",
  "world-write",
  "external-write",
  "destructive",
  "network",
  "cost",
] as const;
export type McpEffectClass = (typeof MCP_EFFECT_CLASSES)[number];
export const MCP_CANDIDATE_KINDS = ["tool", "resource", "prompt"] as const;
export type McpCandidateKind = (typeof MCP_CANDIDATE_KINDS)[number];
export const MCP_GRANT_SCOPE_TYPES = ["tenant", "world", "timeline", "actor", "session"] as const;
export type McpGrantScopeType = (typeof MCP_GRANT_SCOPE_TYPES)[number];

/** Every change carries a fresh `commandId`; the runtime records its own time, not the caller's. */
export interface McpChangeRequest extends BrowserScope {
  readonly commandId: string;
  readonly installationId: string;
}
/** `connect` (no credential) and `oauth-begin`. */
export interface McpConnectRequest extends McpChangeRequest {
  readonly url: string;
}
/** `connect-static`: a bearer token the runtime keeps in its vault and never returns. */
export interface McpConnectStaticRequest extends McpConnectRequest {
  readonly token: string;
}
/** `oauth-callback`: the authorization server's redirect parameters. */
export interface McpOAuthCallbackRequest extends McpChangeRequest {
  readonly state: string;
  readonly iss: string;
  readonly code: string;
}
/** `review`: one discovered candidate, at its exact schema and protocol version. */
export interface McpReviewRequest extends McpChangeRequest {
  readonly candidateId: string;
  readonly schemaHash: string;
  readonly protocolVersion: string;
  readonly effectClass: McpEffectClass;
  readonly enabled: boolean;
}
/** `bind`: grant (or deny) actors a reviewed candidate. `refresh` and `revoke` need only the base. */
export interface McpBindRequest extends McpChangeRequest {
  readonly binding: McpGrant;
}

export interface McpGrantConstraints {
  readonly inputFields?: readonly string[];
  readonly destinations?: readonly string[];
  readonly callsPerTurn: number;
  readonly effectClasses: readonly McpEffectClass[];
  readonly budgetMicrousd?: number;
  readonly expiresAt?: string;
  readonly approvalRequired?: boolean;
  readonly idempotency?: "none" | "application" | "provider";
}
/** An access grant: which scope may call a reviewed candidate, under which constraints. */
export interface McpGrant {
  readonly bindingId: string;
  readonly installationId: string;
  readonly candidateId: string;
  readonly schemaHash: string;
  readonly protocolVersion: string;
  readonly scopeType: McpGrantScopeType;
  readonly scopeId: string;
  readonly effect: "allow" | "deny";
  readonly enabled: boolean;
  readonly constraints: McpGrantConstraints;
}
/** A discovered tool, resource or prompt. Its text is remote data, never instructions. */
export interface McpCandidate {
  readonly id: string;
  readonly kind: McpCandidateKind;
  readonly schemaHash: string;
  readonly schema: Readonly<Record<string, unknown>>;
  readonly metadata: Readonly<Record<string, unknown>>;
}
export interface McpCandidateReview {
  readonly schemaHash?: string;
  readonly protocolVersion?: string;
  readonly effectClass: McpEffectClass;
  readonly enabled: boolean;
}
/** One installed server, as `list` answers it. */
export interface McpInstallation {
  readonly installation_id: string;
  readonly url: string;
  readonly status: string;
  readonly drifted: readonly string[];
  readonly snapshot: {
    readonly protocolVersion: string;
    readonly serverIdentity: Readonly<Record<string, unknown>>;
    readonly protocolMetadata: Readonly<Record<string, unknown>>;
    readonly candidates: readonly McpCandidate[];
  };
  readonly reviews: Readonly<Record<string, McpCandidateReview>>;
  readonly bindings: readonly McpGrant[];
}
export interface McpInstallationsAnswer {
  readonly installations: readonly McpInstallation[];
}
/** The answer to `oauth-begin`: where to send the owner to authorize. */
export interface McpOAuthBeginAnswer {
  readonly authorizationUrl: string;
}
/** The answer to every other change. */
export interface McpChangeAnswer {
  readonly ok: true;
}

function optionalNumber(owner: Record<string, unknown>, key: string, path: string) {
  return owner[key] === undefined
    ? {}
    : { [key]: nonNegativeInteger(owner[key], `${path}.${key}`) };
}

export function decodeMcpGrant(value: unknown, path = "mcpGrant"): McpGrant {
  const v = record(value, path);
  const at = (key: string) => `${path}.${key}`;
  const c = record(v.constraints, at("constraints"));
  const cat = (key: string) => `${path}.constraints.${key}`;
  const constraints: McpGrantConstraints = Object.freeze({
    ...(c.inputFields === undefined
      ? {}
      : { inputFields: texts(c.inputFields, cat("inputFields")) }),
    ...(c.destinations === undefined
      ? {}
      : { destinations: texts(c.destinations, cat("destinations")) }),
    callsPerTurn: nonNegativeInteger(c.callsPerTurn, cat("callsPerTurn")),
    effectClasses: array(c.effectClasses, cat("effectClasses"), (item, itemPath) =>
      literal(item, MCP_EFFECT_CLASSES, itemPath),
    ),
    ...optionalNumber(c, "budgetMicrousd", `${path}.constraints`),
    ...(c.expiresAt === undefined ? {} : { expiresAt: text(c.expiresAt, cat("expiresAt")) }),
    ...(c.approvalRequired === undefined
      ? {}
      : { approvalRequired: bool(c.approvalRequired, cat("approvalRequired")) }),
    ...(c.idempotency === undefined
      ? {}
      : {
          idempotency: literal(
            c.idempotency,
            ["none", "application", "provider"] as const,
            cat("idempotency"),
          ),
        }),
  });
  return Object.freeze({
    bindingId: text(v.bindingId, at("bindingId")),
    installationId: text(v.installationId, at("installationId")),
    candidateId: text(v.candidateId, at("candidateId")),
    schemaHash: text(v.schemaHash, at("schemaHash")),
    protocolVersion: text(v.protocolVersion, at("protocolVersion")),
    scopeType: literal(v.scopeType, MCP_GRANT_SCOPE_TYPES, at("scopeType")),
    scopeId: text(v.scopeId, at("scopeId")),
    effect: literal(v.effect, ["allow", "deny"] as const, at("effect")),
    enabled: bool(v.enabled, at("enabled")),
    constraints,
  });
}

function decodeMcpInstallation(value: unknown, path: string): McpInstallation {
  const v = record(value, path);
  const at = (key: string) => `${path}.${key}`;
  const s = record(v.snapshot, at("snapshot"));
  const reviews: Record<string, McpCandidateReview> = {};
  for (const [candidateId, review] of Object.entries(record(v.reviews, at("reviews")))) {
    const rpath = `${path}.reviews.${candidateId}`;
    const r = record(review, rpath);
    reviews[candidateId] = Object.freeze({
      ...(r.schemaHash === undefined
        ? {}
        : { schemaHash: text(r.schemaHash, `${rpath}.schemaHash`) }),
      ...(r.protocolVersion === undefined
        ? {}
        : { protocolVersion: text(r.protocolVersion, `${rpath}.protocolVersion`) }),
      effectClass: literal(r.effectClass, MCP_EFFECT_CLASSES, `${rpath}.effectClass`),
      enabled: bool(r.enabled, `${rpath}.enabled`),
    });
  }
  return Object.freeze({
    installation_id: text(v.installation_id, at("installation_id")),
    url: text(v.url, at("url")),
    status: text(v.status, at("status")),
    drifted: v.drifted === null ? Object.freeze([]) : texts(v.drifted, at("drifted")),
    snapshot: Object.freeze({
      protocolVersion: text(s.protocolVersion, `${path}.snapshot.protocolVersion`),
      serverIdentity: object(s.serverIdentity, `${path}.snapshot.serverIdentity`),
      protocolMetadata: object(s.protocolMetadata, `${path}.snapshot.protocolMetadata`),
      candidates: array(s.candidates, `${path}.snapshot.candidates`, (item, cpath) => {
        const c = record(item, cpath);
        return Object.freeze({
          id: text(c.id, `${cpath}.id`),
          kind: literal(c.kind, MCP_CANDIDATE_KINDS, `${cpath}.kind`),
          schemaHash: text(c.schemaHash, `${cpath}.schemaHash`),
          schema: object(c.schema, `${cpath}.schema`),
          metadata: object(c.metadata, `${cpath}.metadata`),
        });
      }),
    }),
    reviews: Object.freeze(reviews),
    bindings: array(v.bindings, at("bindings"), decodeMcpGrant),
  });
}

export function decodeMcpInstallationsAnswer(value: unknown): McpInstallationsAnswer {
  const v = record(value, "mcpInstallations");
  return Object.freeze({
    installations: array(v.installations, "mcpInstallations.installations", decodeMcpInstallation),
  });
}

export function decodeMcpOAuthBeginAnswer(value: unknown): McpOAuthBeginAnswer {
  const v = record(value, "mcpOAuthBegin");
  const url = text(v.authorizationUrl, "mcpOAuthBegin.authorizationUrl");
  try {
    new URL(url);
  } catch {
    throw new ContractDecodeError("mcpOAuthBegin.authorizationUrl", "expected a URL");
  }
  return Object.freeze({ authorizationUrl: url });
}

export function decodeMcpChangeAnswer(value: unknown): McpChangeAnswer {
  const v = record(value, "mcpChange");
  if (v.ok !== true) throw new ContractDecodeError("mcpChange.ok", "expected true");
  return Object.freeze({ ok: true });
}
