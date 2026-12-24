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
export const VISITOR_SENSE = "visitor.sense";
export const VISITOR_HEARING = "visitor.hearing";
export const VISITOR_REFEREE = "visitor.referee";
export const VISITOR_USE = "visitor.use";
export const VISITOR_PLAY = "visitor.play";
export const VISITOR_MEDIA = "visitor.media";
export const VISITOR_MOBILITY = "visitor.mobility";
/** The command that brings a desk-passed photo or recording into the world, and its event. */
export const VISITOR_BRING = "visitor.bring";
export const VISITOR_BROUGHT = "visitor.brought";
/** The command that takes a deleted photo or recording out of the world, and its event. */
export const VISITOR_WITHDRAW = "visitor.withdraw";
export const VISITOR_WITHDRAWN = "visitor.withdrawn";
export const VISITOR_COMMONS = "visitor.commons";
/** A resident's spoken answer to a visitor; only the runtime's guest talk route builds one. */
export const VISITOR_ANSWER = "visitor.answer";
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
    "McpBindingChanged",
    "McpReadRequested",
    "ModerationShadowRecorded",
    CLOCK_POLICY_CHANGED,
    RULE_CONTROL_CHANGED,
    VISITOR_SENSE,
    VISITOR_HEARING,
    VISITOR_COMMONS,
    VISITOR_MOBILITY,
    VISITOR_BROUGHT,
    VISITOR_WITHDRAWN,
    VISITOR_REFEREE,
    VISITOR_USE,
    VISITOR_MEDIA,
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
 * Actor subscription types in UTF-16 order. Private visitor and cognitive evidence stays out.
 */
export const JOURNAL_EVENT_TYPES: readonly string[] = Object.freeze(
  [
    ...new Set(
      JOURNAL_EVENT_REGISTRY.entries
        .map((entry) => entry.type)
        .filter(
          (type) =>
            !isCognitiveEventType(type) && type !== VISITOR_SENSE && type !== VISITOR_HEARING,
        ),
    ),
  ].sort(compareUtf16),
);
