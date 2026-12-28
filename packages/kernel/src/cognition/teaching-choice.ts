// package-export: *

import type { PersonalityState, WorldState } from "@clockgrove/domain";
import type { ExecuteOptions } from "../execute/executor.js";
import { refusal } from "../execute/refusal.js";
import {
  type DemonstratePayload,
  executeWorldKernel,
  type InvitePayload,
  type TeachPayload,
  type TellPayload,
  type WorldCommand,
  type WorldKernelInput,
  type WorldKernelOutcome,
} from "../world.js";
import {
  DEFAULT_RELATIONSHIP_POLICY,
  type RelationshipHistoryRevision,
  type RelationshipPolicy,
  relationshipIdOf,
  relationshipsOn,
  startingTrust,
} from "./relationships.js";

export type TeachingCandidate =
  | Readonly<{ type: "social.tell"; payload: TellPayload }>
  | Readonly<{ type: "social.teach"; payload: TeachPayload }>
  | Readonly<{ type: "social.demonstrate"; payload: DemonstratePayload }>
  | Readonly<{ type: "social.lead"; payload: InvitePayload }>;
export type TeachingMode = TeachingCandidate["type"];
export interface TeachingChoiceInput {
  readonly recipientId: string;
  readonly candidates: readonly TeachingCandidate[];
  /** Owner-settled private relationship history, as for the cognition fold. */
  readonly relationships?: Readonly<{
    policy: RelationshipPolicy;
    history: readonly RelationshipHistoryRevision[];
  }>;
}
export interface TeachingChoiceTrace {
  readonly actorId: string;
  readonly recipientId: string;
  readonly trust: number;
  readonly preferred: TeachingMode;
  readonly selected: TeachingMode;
}
export interface TeachingChoiceOutcome {
  readonly choice: TeachingChoiceTrace | null;
  readonly outcome: WorldKernelOutcome;
}

const MODES: readonly TeachingMode[] = [
  "social.tell",
  "social.teach",
  "social.demonstrate",
  "social.lead",
];

function preference(personality: PersonalityState | undefined): TeachingMode {
  const styled = MODES.find((mode) => mode === `social.${personality?.communicationStyle}`);
  if (styled !== undefined) return styled;
  for (const [trait, mode] of [
    ["patient", "social.teach"],
    ["hands-on", "social.demonstrate"],
    ["guiding", "social.lead"],
  ] as const)
    if (personality?.traits.includes(trait)) return mode;
  return "social.tell";
}

function trustAt(input: WorldKernelInput, choice: TeachingChoiceInput, actorId: string): number {
  const policy = choice.relationships?.policy ?? DEFAULT_RELATIONSHIP_POLICY;
  const time = Number(input.partition.state.simulationTime);
  const id = relationshipIdOf(input.partition.state.worldId, choice.recipientId, actorId, "trust");
  let latest: RelationshipHistoryRevision["payload"] | undefined;
  if (relationshipsOn(policy, choice.recipientId)) {
    for (const { payload } of choice.relationships?.history ?? []) {
      if (
        payload.relationshipId === id &&
        payload.simulationTime <= time &&
        BigInt(payload.provenance.sources.find(({ kind }) => kind === "event")?.revision ?? 0) <=
          input.partition.revision &&
        (latest === undefined || payload.revision > latest.revision)
      )
        latest = payload;
    }
  }
  return latest === undefined
    ? startingTrust(policy, choice.recipientId, actorId)
    : Math.max(
        0,
        latest.magnitude -
          Math.floor((time - latest.simulationTime) / policy.decayIntervalMs) *
            policy.types.trust.decay,
      );
}

/** Selects one proposal, then executes it through the ordinary world-command boundary. */
export function executeTeachingChoice(
  input: WorldKernelInput,
  choice: TeachingChoiceInput,
  options?: ExecuteOptions<WorldState>,
): TeachingChoiceOutcome {
  const invalid = (path: string): TeachingChoiceOutcome => ({
    choice: null,
    outcome: { ok: false, error: refusal("invalid-input", path) },
  });
  if (input.input.kind !== "command") return invalid("input.kind");
  const actorId = input.attribution.effectiveActorId;
  if (typeof actorId !== "string") return invalid("attribution.effectiveActorId");
  if (
    typeof choice.recipientId !== "string" ||
    choice.recipientId.length === 0 ||
    !Array.isArray(choice.candidates) ||
    choice.candidates.length === 0 ||
    choice.candidates.length > MODES.length
  )
    return invalid("choice.candidates");
  const candidates = new Map<TeachingMode, TeachingCandidate>();
  for (const candidate of choice.candidates) {
    if (
      candidate === null ||
      typeof candidate !== "object" ||
      !MODES.includes(candidate.type) ||
      candidates.has(candidate.type) ||
      candidate.payload === null ||
      typeof candidate.payload !== "object" ||
      candidate.payload.recipientId !== choice.recipientId
    )
      return invalid("choice.candidates");
    candidates.set(candidate.type, candidate);
  }
  const personality = input.partition.state.entities.find(
    (entity) => entity.objectId === actorId,
  )?.personality;
  const preferred = preference(personality);
  const trust = trustAt(input, choice, actorId);
  const order: readonly TeachingMode[] =
    trust < DEFAULT_RELATIONSHIP_POLICY.strangerTrust
      ? ["social.demonstrate", "social.lead", preferred, ...MODES]
      : [preferred, ...MODES];
  const selected = order
    .map((mode) => candidates.get(mode))
    .find((candidate) => candidate !== undefined);
  if (selected === undefined) return invalid("choice.candidates");
  const command = {
    ...input.input.command,
    type: selected.type,
    payload: selected.payload,
  } as unknown as WorldCommand;
  return {
    choice: Object.freeze({
      actorId,
      recipientId: choice.recipientId,
      trust,
      preferred,
      selected: selected.type,
    }),
    outcome: executeWorldKernel({ ...input, input: { kind: "command", command } }, options),
  };
}
