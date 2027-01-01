/**
 * WorldChangeset v1 (docs/protocols/changesets.md): a world change expressed as data. The domain's
 * `validateWorldChangeset` parses, validates and normalizes it against a declared base; see
 * docs/protocols/changesets.md. Rule and region payloads are the domain's `RuleDefinition` and
 * `SpatialRegion`, so this package types them by parameter and never imports the domain.
 */

export const CHANGESET_SCHEMA_VERSION = 1 as const;
/** Owner decision (issue 531): at most 256 operations per changeset. */
export const CHANGESET_MAX_OPERATIONS = 256;
/** Owner decision (issue 531): at most 256 KiB per changeset, as UTF-8 canonical bytes. */
export const CHANGESET_MAX_BYTES = 256 * 1024;
/** Assumptions, questions, grants, expected effects, risks and base heads: at most 64 each. */
export const CHANGESET_MAX_LIST = 64;
export const CHANGESET_MAX_OPTIONS = 16;
export const CHANGESET_MAX_ID_LENGTH = 128;
export const CHANGESET_MAX_TEXT_LENGTH = 1000;
export const CHANGESET_MAX_SUMMARY_LENGTH = 2000;

/** The eleven top-level fields of a v1 changeset, exactly. */
export const CHANGESET_FIELDS = Object.freeze([
  "changesetId",
  "source",
  "base",
  "intentSummary",
  "assumptions",
  "questions",
  "operations",
  "requiredGrants",
  "expectedEffects",
  "risks",
  "compiler",
] as const);

/** Operation targets in canonical order. */
export const CHANGESET_TARGETS = Object.freeze([
  "entity",
  "component",
  "relationship",
  "rule",
  "schedule",
  "space",
  "portal",
  "asset-binding",
  "policy-reference",
] as const);
export type ChangesetTarget = (typeof CHANGESET_TARGETS)[number];

/** Operation actions in canonical (phase) order. */
export const CHANGESET_ACTIONS = Object.freeze([
  "create",
  "update",
  "move",
  "seed",
  "remove",
] as const);
export type ChangesetAction = (typeof CHANGESET_ACTIONS)[number];

/** The grant each operation needs; `requiredGrants` lists exactly the needed set. */
export const CHANGESET_GRANTS = Object.freeze({
  entity: "world.author.entities",
  component: "world.author.entities",
  relationship: "world.author.entities",
  rule: "world.author.rules",
  schedule: "world.author.schedules",
  space: "world.author.spaces",
  portal: "world.author.spaces",
  "asset-binding": "world.author.assets",
  "policy-reference": "world.author.policies",
  move: "world.author.entities",
  seed: "world.author.resources",
} as const);
export type ChangesetGrant = (typeof CHANGESET_GRANTS)[keyof typeof CHANGESET_GRANTS];

/** An existing or created object by ID, or a create in this changeset by its symbol. */
export type ChangesetRef = Readonly<{ id: string }> | Readonly<{ symbol: string }>;

export interface AuthoringSource {
  readonly kind: "hand-authored" | "compiler";
  readonly authorRef: string;
}

export interface ChangesetHead {
  readonly partitionId: string;
  readonly revision: bigint;
}

/** The declared base: a timeline and its partition head vector, strictly ordered by partition ID. */
export interface TimelineRevisionRef {
  readonly timelineId: string;
  readonly heads: readonly ChangesetHead[];
}

export interface ChangesetAssumption {
  readonly id: string;
  readonly text: string;
}

export interface ClarificationOption {
  readonly id: string;
  readonly label: string;
}

/** Answered by option ID only; `note` may add text but never replaces the option. */
export interface ClarificationAnswer {
  readonly optionId: string;
  readonly note: string | null;
}

export interface ClarificationQuestion {
  readonly id: string;
  readonly text: string;
  readonly options: readonly ClarificationOption[];
  readonly answer: ClarificationAnswer | null;
}

export interface GrantRequirement {
  readonly grant: string;
}

export interface ExpectedEffect {
  readonly id: string;
  readonly summary: string;
  readonly operationIds: readonly string[];
}

export interface AuthoringRisk {
  readonly id: string;
  readonly level: "low" | "medium" | "high";
  readonly summary: string;
}

export interface VersionRef {
  readonly name: string;
  readonly version: string;
}

/** A component value: plain JSON-like data (strings, booleans, safe integers, bigints, null). */
export type ChangesetValue =
  | null
  | string
  | boolean
  | number
  | bigint
  | readonly ChangesetValue[]
  | Readonly<{ [key: string]: ChangesetValue }>;

interface OperationBase {
  readonly opId: string;
}
interface CreateBase extends OperationBase {
  readonly action: "create";
  readonly id: string;
  /** A local name other operations may reference as `{symbol}`; null when unused. */
  readonly symbol: string | null;
}
interface UpdateBase extends OperationBase {
  readonly action: "update";
  readonly id: ChangesetRef;
}
interface RemoveBase<T extends ChangesetTarget> extends OperationBase {
  readonly action: "remove";
  readonly target: T;
  readonly id: ChangesetRef;
}

export interface EntityFields {
  readonly archetypeId: string;
  readonly spaceId: ChangesetRef;
  readonly locationId: ChangesetRef | null;
}
export interface ComponentFields {
  readonly entityId: ChangesetRef;
  readonly componentType: string;
  readonly componentVersion: number;
  readonly value: ChangesetValue;
}
export interface RelationshipFields {
  readonly kind: string;
  readonly fromId: ChangesetRef;
  readonly toId: ChangesetRef;
}
export interface ScheduleFields {
  readonly everyMs: bigint;
  readonly offsetMs: bigint;
  readonly commandType: string;
  readonly commandVersion: number;
}
export interface PortalFields {
  readonly fromSpaceId: ChangesetRef;
  readonly toSpaceId: ChangesetRef;
}
export interface AssetBindingFields {
  readonly subjectId: ChangesetRef;
  readonly assetId: string;
}
export interface PolicyReferenceFields {
  /** A policy reference `name@version` from the pack catalog's policies. */
  readonly policyRef: string;
}

type Crud<T extends ChangesetTarget, F> =
  | (CreateBase & { readonly target: T } & F)
  | (UpdateBase & { readonly target: T } & F)
  | RemoveBase<T>;

/** A rule's ID is its `RuleDefinition.id`; create and update carry the whole definition. */
export type RuleOperation<Rule> =
  | (CreateBase & { readonly target: "rule"; readonly rule: Rule })
  | (UpdateBase & { readonly target: "rule"; readonly rule: Rule })
  | RemoveBase<"rule">;

/** A space is a spatial region whose `regionId` equals the operation's ID. */
export type SpaceOperation<Region> =
  | (CreateBase & { readonly target: "space"; readonly region: Region })
  | (UpdateBase & { readonly target: "space"; readonly region: Region })
  | RemoveBase<"space">;

/** Moving an occupied entity, or into an occupied location, needs an occupancy choice. */
export interface MoveOperation extends OperationBase {
  readonly action: "move";
  readonly entityId: ChangesetRef;
  readonly toSpaceId: ChangesetRef;
  readonly toLocationId: ChangesetRef | null;
  readonly occupancy: "carry" | "evict" | null;
}

export type SeedOperation = OperationBase &
  (
    | Readonly<{ action: "seed"; kind: "resource"; entityId: ChangesetRef; quantity: bigint }>
    | Readonly<{
        action: "seed";
        kind: "environment";
        field: "weather.rainIntensity";
        value: number;
      }>
  );

export type ChangesetOperation<Rule = unknown, Region = unknown> =
  | Crud<"entity", EntityFields>
  | Crud<"component", ComponentFields>
  | Crud<"relationship", RelationshipFields>
  | RuleOperation<Rule>
  | Crud<"schedule", ScheduleFields>
  | SpaceOperation<Region>
  | Crud<"portal", PortalFields>
  | Crud<"asset-binding", AssetBindingFields>
  | Crud<"policy-reference", PolicyReferenceFields>
  | MoveOperation
  | SeedOperation;

export interface WorldChangeset<Rule = unknown, Region = unknown> {
  readonly changesetId: string;
  readonly source: AuthoringSource;
  readonly base: TimelineRevisionRef;
  readonly intentSummary: string;
  readonly assumptions: readonly ChangesetAssumption[];
  readonly questions: readonly ClarificationQuestion[];
  readonly operations: readonly ChangesetOperation<Rule, Region>[];
  readonly requiredGrants: readonly GrantRequirement[];
  readonly expectedEffects: readonly ExpectedEffect[];
  readonly risks: readonly AuthoringRisk[];
  readonly compiler: VersionRef;
}

/** What one command may cause, for the static rule-cycle check. */
export interface ChangesetCommandEffect {
  readonly type: string;
  readonly version: number;
  readonly emits: readonly Readonly<{ eventType: string; eventVersion: number }>[];
  /** It moves objects, so it may fire any geofence trigger. */
  readonly moves: boolean;
  /** Threshold quantities it may change. */
  readonly quantities: readonly string[];
}

/**
 * The installed pack's vocabulary and the items it already installed that the `WorldState` does
 * not carry. Every list holds IDs, except `componentTypes` (`type@version`) and `archetypes` and
 * `policies` (pinned `name@version` references).
 */
export interface ChangesetPackCatalog {
  readonly archetypes: readonly string[];
  readonly componentTypes: readonly string[];
  readonly relationshipKinds: readonly string[];
  readonly assets: readonly string[];
  readonly policies: readonly string[];
  /** Existing items by ID, for update and remove. */
  readonly components: readonly string[];
  readonly relationships: readonly string[];
  readonly rules: readonly string[];
  readonly schedules: readonly string[];
  readonly assetBindings: readonly string[];
  readonly policySlots: readonly string[];
}

export const CHANGESET_REFUSAL_CODES = Object.freeze([
  "invalid_type",
  "unknown_field",
  "missing_field",
  "out_of_range",
  "too_many_operations",
  "too_large",
  "forbidden_content",
  "credential",
  "prompt_rule",
  "duplicate_id",
  "base_mismatch",
  "unknown_reference",
  "unknown_symbol",
  "already_exists",
  "unknown_archetype",
  "unknown_component_type",
  "unknown_relationship_kind",
  "unknown_asset",
  "unknown_policy",
  "unknown_command",
  "invalid_region",
  "invalid_rule",
  "rule_cycle",
  "occupancy_required",
  "placement_by_update",
  "removed_reference",
  "still_referenced",
  "grant_missing",
  "grant_unneeded",
  "grant_unknown",
  "question_free_text",
  "question_unknown_option",
] as const);
export type ChangesetRefusalCode = (typeof CHANGESET_REFUSAL_CODES)[number];

export interface ChangesetRefusal {
  readonly code: ChangesetRefusalCode;
  readonly path: string;
  readonly message: string;
}

export type ChangesetValidation<Rule = unknown, Region = unknown> =
  | Readonly<{ status: "refused"; refusals: readonly ChangesetRefusal[] }>
  | (Readonly<{
      changeset: WorldChangeset<Rule, Region>;
      changesetHash: string;
      /** IDs of unanswered questions; empty exactly when `applicable`. */
      unanswered: readonly string[];
    }> &
      (Readonly<{ status: "needs_answers" }> | Readonly<{ status: "applicable" }>));
