import {
  COGNITIVE_EVENT_TYPES,
  cognitiveEventSchemaVersion,
  createEventTypeRegistry,
  isCognitiveEventType,
} from "@clockgrove/contracts";
import { compareUtf16 } from "@clockgrove/domain";
import { worldRegistryIdentity } from "@clockgrove/kernel";
import { CLOCK_POLICY_CHANGED } from "./timeline-clock.js";
import {
  VISITOR_DECISION,
  VISITOR_HEARING,
  VISITOR_HOLDING,
  VISITOR_SENSE,
} from "./visitor/events.js";
import { VISITOR_EVENT_TYPES } from "./visitor/registered.js";

export const WORLD_GENESIS_CREATED = "WorldGenesisCreated";
export const WORLD_SEED_COMMAND_APPLIED = "WorldSeedCommandApplied";
export const WORLD_PROJECTION_VERIFIED = "WorldProjectionVerified";
export const WORLD_READY = "WorldReady";
export const RULE_CONTROL_CHANGED = "RuleControlChanged";
/** The world's owner read what its visitors hold unseen; the event says who and when, never what. */
export const HOLDINGS_READ = "HoldingsRead";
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
    "McpBindingChanged",
    "McpReadRequested",
    "ModerationShadowRecorded",
    CLOCK_POLICY_CHANGED,
    RULE_CONTROL_CHANGED,
    HOLDINGS_READ,
    ...VISITOR_EVENT_TYPES,
    ...WORLD_KERNEL_EVENT_TYPES,
  ].map((type) => ({ type, schemaVersion: 2 })),
  ...COGNITIVE_EVENT_TYPES.map((type) => ({
    type,
    schemaVersion: cognitiveEventSchemaVersion(type),
  })),
]);

/**
 * Actor subscription types in UTF-16 order. Private visitor and cognitive evidence stays out.
 */
export const JOURNAL_EVENT_TYPES: readonly string[] = Object.freeze(
  [
    ...new Set(
      JOURNAL_EVENT_REGISTRY.entries
        .map((entry) => entry.type)
        .filter(
          (type) =>
            !isCognitiveEventType(type) &&
            type !== VISITOR_SENSE &&
            type !== VISITOR_DECISION &&
            type !== VISITOR_HEARING &&
            type !== VISITOR_HOLDING,
        ),
    ),
  ].sort(compareUtf16),
);
