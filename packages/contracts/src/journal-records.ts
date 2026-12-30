import { type ActorAddress, type ActorTargetBinding, decodeActorAddress } from "./actor-address.js";
import { isAuthoringCommandType } from "./authoring-commands.js";
import { COMMAND_RECEIPT_STATUSES, type CommandReceiptStatus } from "./browser-protocol.js";
import {
  type CallerAuthentication,
  type CallerKind,
  decodeCallerAuthentication,
  decodeCallerKind,
} from "./caller.js";
import { CHANGESET_GRANTS, CHANGESET_MAX_OPERATIONS } from "./changesets.js";
import { uniqueIds } from "./execution-context.js";
import type {
  ActionId,
  AuthorityDecisionId,
  CausationId,
  CommandId,
  CorrelationId,
  EventId,
  GrantRef,
  PrincipalId,
  RoleId,
  TenantId,
  TimelineId,
  WorldId,
  WorldMembershipId,
  WorldPersonaId,
} from "./ids.js";
import { decodeOpaqueId } from "./ids.js";
import { decodePrivacyCeiling, type PrivacyCeiling } from "./privacy.js";
import { decodePackUpgradeEvidence } from "./promotion/index.js";
import type { CommandEnvelope } from "./protocol.js";
import { type AttributionIntent, decodeAttributionIntent, decodeExpected } from "./protocol.js";
import {
  array,
  ContractDecodeError,
  exactKeys,
  freeze,
  integer,
  literal,
  literalVersion,
  optional,
  record,
  string,
} from "./validation.js";

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u;

function isoTimestamp(value: unknown, path: string): string {
  const decoded = string(value, path);
  if (!ISO_TIMESTAMP.test(decoded) || Number.isNaN(Date.parse(decoded))) {
    throw new ContractDecodeError(path, "expected an ISO-8601 UTC timestamp");
  }
  return decoded;
}

function id<Name extends string>(
  input: Record<string, unknown>,
  key: string,
  name: Name,
  path: string,
) {
  return decodeOpaqueId(input[key], name, `${path}.${key}`);
}

function optionalId<Name extends string>(
  input: Record<string, unknown>,
  key: string,
  name: Name,
  path: string,
) {
  return optional(input, key, (item, itemPath) => decodeOpaqueId(item, name, itemPath), path);
}

type WithoutUndefined<T> = {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};

function withDefined<T extends object>(fields: T): WithoutUndefined<T> {
  return Object.fromEntries(
    Object.entries(fields).filter(([, item]) => item !== undefined),
  ) as WithoutUndefined<T>;
}

function decodeMobility(value: unknown, path: string) {
  const input = record(value, path);
  exactKeys(input, ["kind", "objectIds", "versions"], [], path);
  return freeze({
    kind: string(input.kind, path + ".kind"),
    objectIds: uniqueIds(input.objectIds, "ObjectId", path + ".objectIds"),
    versions: array(input.versions, path + ".versions", (item, key) => {
      const binding = record(item, key);
      exactKeys(binding, ["policyId", "policyVersion", "scopeType", "scopeId"], [], key);
      return freeze({
        policyId: string(binding.policyId, key + ".policyId"),
        policyVersion: string(binding.policyVersion, key + ".policyVersion"),
        scopeType: string(binding.scopeType, key + ".scopeType"),
        scopeId: string(binding.scopeId, key + ".scopeId"),
      });
    }),
  });
}

export interface AuthorityDecisionInputs {
  /** The player tried something in their own words, which only they may read. */
  readonly ownWords?: "redacted";
  readonly mobility?: ReturnType<typeof decodeMobility>;
  readonly principalId?: PrincipalId;
  readonly worldMembershipId?: WorldMembershipId;
  readonly personaId?: WorldPersonaId;
  readonly roles: readonly RoleId[];
  readonly grants: readonly GrantRef[];
  readonly privacyCeiling: PrivacyCeiling;
  /** Who decided and how they were authenticated; the caller's facts are deliberately not recorded. */
  readonly callerKind?: CallerKind;
  readonly authentication?: CallerAuthentication;
  readonly promotion?: ReturnType<typeof decodePromotionAdmission>;
  readonly changeset?: ReturnType<typeof decodeChangesetAdmission>;
}

export interface AuthorityDecision {
  readonly version: 1;
  readonly authorityDecisionId: AuthorityDecisionId;
  readonly outcome: "allow" | "deny";
  readonly tenantId: TenantId;
  readonly worldId: WorldId;
  readonly timelineId: TimelineId;
  readonly commandId: CommandId;
  readonly actionId: ActionId;
  readonly attribution: AttributionIntent;
  readonly inputs: AuthorityDecisionInputs;
  readonly reasonCode?: string;
  readonly decidedAt: string;
}

/** Evidence of the semantic operations admitted by a branch authoring request. */
function decodeChangesetAdmission(value: unknown, path: string) {
  const input = record(value, path);
  exactKeys(input, ["id", "hash", "manifestHash", "grants", "commands"], [], path);
  const digest = (value: unknown, where: string, prefixed = false) => {
    const decoded = string(value, where);
    if (!(prefixed ? /^sha256:[0-9a-f]{64}$/u : /^[0-9a-f]{64}$/u).test(decoded))
      throw new ContractDecodeError(where, "invalid digest");
    return decoded;
  };
  if (!Array.isArray(input.commands) || input.commands.length > CHANGESET_MAX_OPERATIONS)
    throw new ContractDecodeError(path + ".commands", "invalid command count");
  const grants = array(input.grants, path + ".grants", (v, where) =>
    literal(v, Object.values(CHANGESET_GRANTS), where),
  );
  const commands = array(input.commands, path + ".commands", (v, where) => {
    const command = record(v, where);
    exactKeys(command, ["opId", "commandId", "type", "version", "grant", "payloadHash"], [], where);
    literalVersion(command.version, 1, where + ".version");
    const type = string(command.type, where + ".type");
    if (!isAuthoringCommandType(type))
      throw new ContractDecodeError(where + ".type", "unknown authoring command");
    const grant = literal(command.grant, Object.values(CHANGESET_GRANTS), where + ".grant");
    if (!grants.includes(grant))
      throw new ContractDecodeError(where + ".grant", "operation grant missing from decision");
    return freeze({
      opId: string(command.opId, where + ".opId"),
      commandId: decodeOpaqueId(command.commandId, "CommandId", where + ".commandId"),
      type,
      version: 1 as const,
      grant,
      payloadHash: digest(command.payloadHash, where + ".payloadHash"),
    });
  });
  return freeze({
    id: string(input.id, path + ".id"),
    hash: digest(input.hash, path + ".hash", true),
    manifestHash: digest(input.manifestHash, path + ".manifestHash"),
    grants,
    commands,
  });
}

/** The creator's confirmed live operations and the original branch intent. */
function decodePromotionAdmission(value: unknown, path: string) {
  const input = record(value, path);
  const keys = [
    "id",
    "branchTimelineId",
    "changesetId",
    "originalHash",
    "manifestHash",
    "rebasedHash",
    "requestHash",
    "operationsHash",
    "confirmationDocument",
    "answersDocument",
  ];
  exactKeys(input, keys, ["packUpgrade"], path);
  const hash = (key: string) => {
    const v = string(input[key], path + "." + key);
    if (!/^sha256:[a-f0-9]{64}$/u.test(v))
      throw new ContractDecodeError(path + "." + key, "invalid digest");
    return v;
  };
  return freeze({
    id: id(input, "id", "PromotionId", path),
    branchTimelineId: id(input, "branchTimelineId", "TimelineId", path),
    changesetId: id(input, "changesetId", "ChangesetId", path),
    originalHash: hash("originalHash"),
    manifestHash: string(input.manifestHash, path + ".manifestHash"),
    rebasedHash: hash("rebasedHash"),
    requestHash: hash("requestHash"),
    operationsHash: hash("operationsHash"),
    confirmationDocument: string(input.confirmationDocument, path + ".confirmationDocument"),
    answersDocument: string(input.answersDocument, path + ".answersDocument"),
    packUpgrade: optional(input, "packUpgrade", decodePackUpgradeEvidence, path),
  });
}

function decodeDecisionInputs(value: unknown, path: string): AuthorityDecisionInputs {
  const input = record(value, path);
  exactKeys(
    input,
    ["roles", "grants", "privacyCeiling"],
    [
      "principalId",
      "worldMembershipId",
      "personaId",
      "callerKind",
      "authentication",
      "changeset",
      "promotion",
      "mobility",
      "ownWords",
    ],
    path,
  );
  if (input.ownWords !== undefined && input.ownWords !== "redacted")
    throw new ContractDecodeError(`${path}.ownWords`, "expected redacted");
  return freeze(
    withDefined({
      ownWords: input.ownWords as "redacted" | undefined,
      principalId: optionalId(input, "principalId", "PrincipalId", path),
      worldMembershipId: optionalId(input, "worldMembershipId", "WorldMembershipId", path),
      personaId: optionalId(input, "personaId", "WorldPersonaId", path),
      mobility: optional(input, "mobility", decodeMobility, path),
      promotion: optional(input, "promotion", decodePromotionAdmission, path),
      changeset: optional(input, "changeset", decodeChangesetAdmission, path),
      roles: uniqueIds(input.roles, "RoleId", `${path}.roles`),
      grants: uniqueIds(input.grants, "GrantRef", `${path}.grants`),
      privacyCeiling: decodePrivacyCeiling(input.privacyCeiling, `${path}.privacyCeiling`),
      callerKind: optional(input, "callerKind", decodeCallerKind, path),
      authentication: optional(input, "authentication", decodeCallerAuthentication, path),
    }),
  );
}

export function decodeAuthorityDecision(
  value: unknown,
  path = "authorityDecision",
): AuthorityDecision {
  const input = record(value, path);
  exactKeys(
    input,
    [
      "version",
      "authorityDecisionId",
      "outcome",
      "tenantId",
      "worldId",
      "timelineId",
      "commandId",
      "actionId",
      "attribution",
      "inputs",
      "decidedAt",
    ],
    ["reasonCode"],
    path,
  );
  literalVersion(input.version, 1, `${path}.version`);
  const outcome = (["allow", "deny"] as const).find((candidate) => candidate === input.outcome);
  if (outcome === undefined)
    throw new ContractDecodeError(`${path}.outcome`, "expected allow or deny");
  const reasonCode = optional(input, "reasonCode", string, path);
  if (outcome === "deny" && reasonCode === undefined) {
    throw new ContractDecodeError(`${path}.reasonCode`, "required for deny");
  }
  if (outcome === "allow" && reasonCode !== undefined) {
    throw new ContractDecodeError(`${path}.reasonCode`, "forbidden for allow");
  }
  const actionId = id(input, "actionId", "ActionId", path);
  const attribution = decodeAttributionIntent(input.attribution, `${path}.attribution`);
  if (attribution.causalRootActionId !== actionId) {
    throw new ContractDecodeError(`${path}.actionId`, "must equal attribution.causalRootActionId");
  }
  return freeze(
    withDefined({
      version: 1 as const,
      authorityDecisionId: id(input, "authorityDecisionId", "AuthorityDecisionId", path),
      outcome,
      tenantId: id(input, "tenantId", "TenantId", path),
      worldId: id(input, "worldId", "WorldId", path),
      timelineId: id(input, "timelineId", "TimelineId", path),
      commandId: id(input, "commandId", "CommandId", path),
      actionId,
      attribution,
      inputs: decodeDecisionInputs(input.inputs, `${path}.inputs`),
      reasonCode,
      decidedAt: isoTimestamp(input.decidedAt, `${path}.decidedAt`),
    }),
  );
}

export type CommandReceiptProvenance = "attributed" | "legacy-wave0";

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export interface CommandReceipt {
  readonly version: 1;
  readonly provenance: CommandReceiptProvenance;
  readonly tenantId: TenantId;
  readonly commandId: CommandId;
  readonly requestHash: string;
  readonly status: CommandReceiptStatus;
  readonly target: ActorAddress;
  readonly attribution?: AttributionIntent;
  readonly actionId?: ActionId;
  readonly correlationId: CorrelationId;
  readonly traceId: string;
  readonly causationId?: CausationId;
  readonly expected: CommandEnvelope<string, unknown>["expected"];
  readonly authorityDecisionId?: AuthorityDecisionId;
  readonly committedEventIds: readonly EventId[];
  readonly result?: JsonValue;
  readonly createdAt: string;
  readonly committedAt?: string;
  readonly failedAt?: string;
}

/** Legal receipt transitions: pending moves to one terminal status; terminal statuses never change. */
export const COMMAND_RECEIPT_TRANSITIONS: Readonly<
  Record<CommandReceiptStatus, readonly CommandReceiptStatus[]>
> = freeze({
  pending: freeze(["committed", "rejected", "failed"] as const),
  committed: freeze([] as const),
  rejected: freeze([] as const),
  failed: freeze([] as const),
});

function jsonValue(value: unknown, path: string): JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new ContractDecodeError(path, "expected a finite number");
    return value;
  }
  if (Array.isArray(value)) return array(value, path, jsonValue);
  const input = record(value, path);
  return freeze(
    Object.fromEntries(
      Object.entries(input).map(([key, item]) => [key, jsonValue(item, `${path}.${key}`)]),
    ),
  );
}

function forbid(present: boolean, path: string, reason: string): void {
  if (present) throw new ContractDecodeError(path, reason);
}

function demand(present: boolean, path: string, reason: string): void {
  if (!present) throw new ContractDecodeError(path, reason);
}

export function decodeCommandReceipt(
  value: unknown,
  binding: ActorTargetBinding,
  path = "commandReceipt",
): CommandReceipt {
  const input = record(value, path);
  exactKeys(
    input,
    [
      "version",
      "provenance",
      "tenantId",
      "commandId",
      "requestHash",
      "status",
      "target",
      "correlationId",
      "traceId",
      "expected",
      "committedEventIds",
      "createdAt",
    ],
    [
      "attribution",
      "actionId",
      "causationId",
      "authorityDecisionId",
      "result",
      "committedAt",
      "failedAt",
    ],
    path,
  );
  literalVersion(input.version, 1, `${path}.version`);
  const provenance = (["attributed", "legacy-wave0"] as const).find(
    (candidate) => candidate === input.provenance,
  );
  if (provenance === undefined)
    throw new ContractDecodeError(`${path}.provenance`, "unknown provenance");
  const status = COMMAND_RECEIPT_STATUSES.find((candidate) => candidate === input.status);
  if (status === undefined) throw new ContractDecodeError(`${path}.status`, "unknown status");

  const tenantId = id(input, "tenantId", "TenantId", path);
  const target = decodeActorAddress(input.target, binding, `${path}.target`);
  if (target.tenantId !== tenantId) {
    throw new ContractDecodeError(`${path}.tenantId`, "must equal target tenant");
  }
  const attribution = optional(input, "attribution", decodeAttributionIntent, path);
  const actionId = optionalId(input, "actionId", "ActionId", path);
  const authorityDecisionId = optionalId(input, "authorityDecisionId", "AuthorityDecisionId", path);
  if (provenance === "attributed") {
    demand(attribution !== undefined, `${path}.attribution`, "required for attributed receipts");
    demand(actionId !== undefined, `${path}.actionId`, "required for attributed receipts");
    if (attribution?.causalRootActionId !== actionId) {
      throw new ContractDecodeError(
        `${path}.actionId`,
        "must equal attribution.causalRootActionId",
      );
    }
    demand(
      (status === "pending") === (authorityDecisionId === undefined),
      `${path}.authorityDecisionId`,
      "required exactly when the receipt is not pending",
    );
  } else {
    forbid(attribution !== undefined, `${path}.attribution`, "forbidden for legacy-wave0 receipts");
    forbid(actionId !== undefined, `${path}.actionId`, "forbidden for legacy-wave0 receipts");
    forbid(
      authorityDecisionId !== undefined,
      `${path}.authorityDecisionId`,
      "forbidden for legacy-wave0 receipts",
    );
  }

  const committedEventIds = uniqueIds(
    input.committedEventIds,
    "EventId",
    `${path}.committedEventIds`,
  );
  forbid(
    status !== "committed" && committedEventIds.length > 0,
    `${path}.committedEventIds`,
    "must be empty unless committed",
  );
  const hasResult = "result" in input;
  const traceId = string(input.traceId, `${path}.traceId`);
  demand(/^(?!0{32})[0-9a-f]{32}$/u.test(traceId), `${path}.traceId`, "expected a W3C trace id");
  const hasResultStatus = status === "committed" || status === "rejected";
  demand(
    hasResult === hasResultStatus,
    `${path}.result`,
    "present exactly for committed and rejected",
  );
  const committedAt = optional(input, "committedAt", isoTimestamp, path);
  const failedAt = optional(input, "failedAt", isoTimestamp, path);
  demand(
    (committedAt !== undefined) === hasResultStatus,
    `${path}.committedAt`,
    "present exactly for committed and rejected",
  );
  demand(
    (failedAt !== undefined) === (status === "failed"),
    `${path}.failedAt`,
    "present exactly for failed",
  );

  return freeze(
    withDefined({
      version: 1 as const,
      provenance,
      tenantId,
      commandId: id(input, "commandId", "CommandId", path),
      requestHash: string(input.requestHash, `${path}.requestHash`),
      status,
      target,
      attribution,
      actionId,
      correlationId: id(input, "correlationId", "CorrelationId", path),
      traceId,
      causationId: optionalId(input, "causationId", "CausationId", path),
      expected: decodeExpected(input.expected, `${path}.expected`),
      authorityDecisionId,
      committedEventIds,
      result: hasResult ? jsonValue(input.result, `${path}.result`) : undefined,
      createdAt: isoTimestamp(input.createdAt, `${path}.createdAt`),
      committedAt,
      failedAt,
    }),
  );
}

export interface EventTypeEntry {
  readonly type: string;
  readonly schemaVersion: number;
}

export interface EventTypeRegistry {
  readonly entries: readonly EventTypeEntry[];
}

export type EventTypeResolutionReason = "unknown-type" | "unknown-version";

export class EventTypeResolutionError extends ContractDecodeError {
  constructor(
    path: string,
    readonly reason: EventTypeResolutionReason,
  ) {
    super(
      path,
      reason === "unknown-type"
        ? "event type is not registered"
        : "schema version is not registered",
    );
    this.name = "EventTypeResolutionError";
  }
}

export function createEventTypeRegistry(entries: readonly EventTypeEntry[]): EventTypeRegistry {
  const seen = new Set<string>();
  const decoded = array(entries, "eventTypeRegistry", (item, path) => {
    const input = record(item, path);
    exactKeys(input, ["type", "schemaVersion"], [], path);
    const type = string(input.type, `${path}.type`);
    const schemaVersion = integer(input.schemaVersion, `${path}.schemaVersion`);
    if (schemaVersion < 1) {
      throw new ContractDecodeError(`${path}.schemaVersion`, "expected a positive integer");
    }
    const key = JSON.stringify([type, schemaVersion]);
    if (seen.has(key)) throw new ContractDecodeError(path, "duplicate event type entry");
    seen.add(key);
    return freeze({ type, schemaVersion });
  });
  return freeze({ entries: decoded });
}

export function resolveEventType(
  registry: EventTypeRegistry,
  type: string,
  schemaVersion: number,
): EventTypeEntry {
  const sameType = registry.entries.filter((entry) => entry.type === type);
  if (sameType.length === 0) throw new EventTypeResolutionError("eventType", "unknown-type");
  const entry = sameType.find((candidate) => candidate.schemaVersion === schemaVersion);
  if (entry === undefined) throw new EventTypeResolutionError("schemaVersion", "unknown-version");
  return entry;
}
