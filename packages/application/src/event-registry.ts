import {
  COGNITIVE_EVENT_TYPES,
  cognitiveEventSchemaVersion,
  createEventTypeRegistry,
  isCognitiveEventType,
} from "@clockgrove/contracts";
import { compareUtf16 } from "@clockgrove/domain";
import { worldRegistryIdentity } from "@clockgrove/kernel";

export const WORLD_GENESIS_CREATED = "WorldGenesisCreated";
export const WORLD_SEED_COMMAND_APPLIED = "WorldSeedCommandApplied";
export const WORLD_PROJECTION_VERIFIED = "WorldProjectionVerified";
export const WORLD_READY = "WorldReady";
export const CLOCK_POLICY_CHANGED = "ClockPolicyChanged";
export const VISITOR_HEARING = "VisitorHearing";
export const VISITOR_SENSE = "VisitorSense";
export const VISITOR_USE = "visitor.use";
export const VISITOR_MOBILITY = "visitor.mobility";
export const VISITOR_SPEECH = "VisitorSpeech";
export const VISITOR_TRANSITION = "VisitorTransition";
export const RULE_CONTROL_CHANGED = "RuleControlChanged";
export const RUNTIME_NO_OP_ACCEPTED = "RuntimeNoOpAccepted";
export const DECISION_SHADOW_RECORDED = "DecisionShadowRecorded";

/**
 * Every event type the Wave 1 world kernel emits, in UTF-16 order. Each is journaled as its own
 * event type (the kernel event's own version stays inside the payload) with privacy `public_scene`.
 */
export const WORLD_KERNEL_EVENT_TYPES: readonly string[] = Object.freeze(
  [...new Set(worldRegistryIdentity().events.map(([type]) => type))].sort(compareUtf16),
);

/**
 * Every event type this repository appends today: the shared journal's at its envelope version 2, and
 * the private cognitive events (`docs/protocols/cognitive-events.md`) at theirs, which append only to
 * an actor's cognitive stream.
 */
export const JOURNAL_EVENT_REGISTRY = createEventTypeRegistry([
  ...[
    WORLD_GENESIS_CREATED,
    WORLD_SEED_COMMAND_APPLIED,
    WORLD_PROJECTION_VERIFIED,
    WORLD_READY,
    RUNTIME_NO_OP_ACCEPTED,
    DECISION_SHADOW_RECORDED,
    "WakeTriageRecorded",
    "GraphExtractionRecorded",
    "McpInstallationChanged",
    "McpReadRequested",
    "ModerationShadowRecorded",
    CLOCK_POLICY_CHANGED,
    RULE_CONTROL_CHANGED,
    VISITOR_HEARING,
    VISITOR_SENSE,
    VISITOR_MOBILITY,
    VISITOR_USE,
    VISITOR_SPEECH,
    VISITOR_TRANSITION,
    ...WORLD_KERNEL_EVENT_TYPES,
  ].map((type) => ({ type, schemaVersion: 2 })),
  ...COGNITIVE_EVENT_TYPES.map((type) => ({
    type,
    schemaVersion: cognitiveEventSchemaVersion(type),
  })),
]);

/**
 * Every shared-journal type the registry holds, in UTF-16 order: what an actor may subscribe to (issue
 * 354). Private cognitive types are not subscribable.
 */
export const JOURNAL_EVENT_TYPES: readonly string[] = Object.freeze(
  [
    ...new Set(
      JOURNAL_EVENT_REGISTRY.entries
        .map((entry) => entry.type)
        .filter((type) => !isCognitiveEventType(type)),
    ),
  ].sort(compareUtf16),
);
