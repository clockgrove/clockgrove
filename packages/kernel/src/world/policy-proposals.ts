import { canonicalSerialize } from "../canonical.js";
import { invalid, type RegistrationResult } from "../execute/refusal.js";
import { WORLD_OWNER } from "../reducers/world.js";
import { choiceScope } from "../scopes.js";
import type { PolicyProposalPayload, WorldCommandRegistry } from "./input.js";
import { MAX_EVENTS_PER_CALL } from "./limits.js";
import { runWorld } from "./running.js";

export function validatePolicyProposalPayload(payload: unknown): void {
  canonicalSerialize(payload);
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) invalid("payload");
  const value = payload as Record<string, unknown>;
  if (
    Object.keys(value).sort().join() !== "evaluationId,proposal,schemaVersion" ||
    value.schemaVersion !== 1
  )
    invalid("payload");
  if (
    typeof value.evaluationId !== "string" ||
    !/^policy-evaluation:[0-9a-f]{64}$/u.test(value.evaluationId)
  )
    invalid("payload.evaluationId");
  const proposal = value.proposal as Record<string, unknown> | null;
  if (typeof proposal !== "object" || proposal === null || Array.isArray(proposal))
    invalid("payload.proposal");
  if (proposal.kind === "stay") {
    if (Object.keys(proposal).join() !== "kind") invalid("payload.proposal");
  } else if (["seek-food", "seek-water", "seek-shelter"].includes(proposal.kind as string)) {
    if (
      Object.keys(proposal).sort().join() !== "kind,targetObjectId" ||
      typeof proposal.targetObjectId !== "string" ||
      !proposal.targetObjectId
    )
      invalid("payload.proposal");
  } else invalid("payload.proposal.kind");
}

export function registerPolicyProposals(commands: WorldCommandRegistry): RegistrationResult {
  const policyProposal = commands.register({
    type: "actor.policy-propose",
    version: 1,
    owner: WORLD_OWNER,
    expectedRevision: "required",
    scope: choiceScope,
    validatePayload: validatePolicyProposalPayload,
    handler: (context) =>
      runWorld(context, {
        type: "actor.policy-propose",
        policyProposal: (context.payload as PolicyProposalPayload).proposal,
        payload: {
          schemaVersion: 1,
          targetTime: context.state.simulationTime,
          maxInputs: 1,
          maxEvents: MAX_EVENTS_PER_CALL,
        },
        inputIdentity: () => canonicalSerialize(context.command),
      }),
  });
  if (!policyProposal.ok) return policyProposal;
  return { ok: true };
}
