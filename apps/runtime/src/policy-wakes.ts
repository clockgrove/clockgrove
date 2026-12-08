import {
  type ArtifactStore,
  type ConversationParticipant,
  decodeCanonicalNode,
  type TurnFiber,
} from "@clockgrove/application";
import {
  type BoundPolicyEvaluation,
  type CompiledPolicyArtifact,
  decodeOpaqueId,
  type ObjectId,
} from "@clockgrove/contracts";
import {
  CANONICAL_ENCODING_VERSION,
  evaluateBoundPolicy,
  freezeCompiledPolicyInputs,
  scoreUtility,
} from "@clockgrove/kernel";
import {
  type PostgreSqlClient,
  PostgreSqlPolicyBindings,
  PostgreSqlRunRecorder,
  PostgreSqlWorldOwnerReader,
  withClientTransaction,
} from "@clockgrove/persistence";
import type { RuntimeScope } from "./types.js";
import { PostgreSqlCommandOwner } from "./world-commands.js";

export interface PolicyWakeResult {
  readonly evaluation: BoundPolicyEvaluation;
  readonly evaluationId: string;
  readonly revision: bigint;
}

/** Reads canonical inputs and seals one first-result receipt per wake through the run writer. */
export async function evaluatePolicyWake(
  client: PostgreSqlClient,
  artifacts: ArtifactStore,
  participant: ConversationParticipant,
  fiber: TurnFiber,
  recoverOnly = false,
): Promise<PolicyWakeResult | undefined> {
  if (fiber.runId === null) throw new Error("policy wake requires a run");
  const scope = fiber.scope as RuntimeScope;
  const actorId = fiber.actorId as ObjectId;
  const recorder = new PostgreSqlRunRecorder(client);
  const activationId = fiber.messageId.slice("activation:".length);
  const existing = await withClientTransaction(client, { authorization: participant }, () =>
    recorder.findPolicyEvaluation(scope.tenantId, activationId),
  );
  const reader = new PostgreSqlWorldOwnerReader(client);
  const route = await reader.route(participant, scope);
  const locator = { ...scope, partitionId: route.partitionId };
  if (existing !== null) {
    const retained = await artifacts.get(participant, {
      ...locator,
      artifactId: decodeOpaqueId(existing.artifactId, "ArtifactId"),
    });
    const evaluation = decodeBytes(retained.bytes) as BoundPolicyEvaluation;
    return {
      evaluation,
      evaluationId: existing.evaluationId,
      revision: BigInt(evaluation.worldRevision ?? "0"),
    };
  }
  if (recoverOnly) return undefined;
  const bindings = await new PostgreSqlPolicyBindings(client).read(participant, {
    ...scope,
    actorId,
  });
  // Latest adoption per source, with the reader's source ordering retained for deterministic selection.
  const latest = bindings.filter(
    (binding, index) => bindings[index + 1]?.source.documentId !== binding.source.documentId,
  );
  const binding = latest[0];
  if (binding === undefined) return undefined;
  const artifact = await withClientTransaction(
    client,
    { authorization: participant, begin: "BEGIN READ ONLY" },
    async () => {
      const result = await client.query(
        `SELECT artifact_bytes FROM clockgrove.compiled_policy_artifacts WHERE tenant_id=$1 AND world_id=$2 AND artifact_hash=$3`,
        [scope.tenantId, scope.worldId, binding.artifactHash],
      );
      const bytes = (result.rows[0] as { artifact_bytes: Uint8Array } | undefined)?.artifact_bytes;
      if (!(bytes instanceof Uint8Array)) throw new Error("policy artifact unavailable");
      return decodeBytes(bytes) as CompiledPolicyArtifact;
    },
  );
  const { inputManifest, revision } =
    binding.status === "active"
      ? await policyWakeInputs(client, participant, fiber, artifact.inputs)
      : { inputManifest: freezeCompiledPolicyInputs({}), revision: 0n };
  const evaluation = evaluateBoundPolicy(
    { status: "compiled", artifactHash: binding.artifactHash, artifact },
    binding,
    inputManifest,
  );
  const receipt = await recorder.recordBoundPolicyEvaluation(
    artifacts,
    participant,
    { ...locator, artifactId: decodeOpaqueId(`policy-input:${activationId}`, "ArtifactId") },
    fiber.sessionId,
    fiber.runId,
    activationId,
    { ...evaluation, worldRevision: revision.toString() },
  );
  const retained = await artifacts.get(participant, {
    ...locator,
    artifactId: decodeOpaqueId(receipt.artifactId, "ArtifactId"),
  });
  const recorded = decodeBytes(retained.bytes) as BoundPolicyEvaluation;
  return {
    evaluation: recorded,
    evaluationId: receipt.evaluationId,
    revision: BigInt(recorded.worldRevision ?? "0"),
  };
}

/** Read the same bounded world and participant-visible belief inputs for observation and dispatch. */
export async function policyWakeInputs(
  client: PostgreSqlClient,
  participant: ConversationParticipant,
  fiber: TurnFiber,
  inputs: CompiledPolicyArtifact["inputs"],
) {
  const reader = new PostgreSqlWorldOwnerReader(client);
  const scope = fiber.scope as RuntimeScope;
  const actorId = fiber.actorId as ObjectId;
  const activationId = fiber.messageId.slice("activation:".length);
  const stored = await reader.hydrate(participant, scope);
  const revision = stored.revision;
  const values: Record<string, number | boolean> = {};
  const state = stored.document.state;
  const actor = state.entities.find((entity) => entity.objectId === actorId);
  if (actor === undefined)
    return { revision, inputManifest: freezeCompiledPolicyInputs(values), eligibleActions: [] };
  const pack = await new PostgreSqlCommandOwner(client).behavior(participant, scope);
  const trace = scoreUtility(state, actor, state.simulationTime, pack.policy, activationId).trace;
  for (const field of inputs) {
    if (field.kind === "need") {
      const value = trace.candidates[0]?.features[field.feature];
      if (value !== undefined)
        values[field.name] = field.feature === "uncomfortable" ? value === 10000n : Number(value);
    } else if (field.kind === "perceived") {
      const candidate = trace.candidates.find(
        (candidate) =>
          "targetObjectId" in candidate.action &&
          candidate.action.targetObjectId === field.targetObjectId,
      );
      if (candidate !== undefined) values[field.name] = candidate.features.perceived === 10000n;
    } else {
      const reference = /^(.*)@([1-9][0-9]*)$/u.exec(field.beliefRef.replace(/^learned:/u, ""));
      if (reference !== null) {
        const result = await withClientTransaction(
          client,
          { authorization: participant, begin: "BEGIN READ ONLY" },
          () =>
            client.query(
              `SELECT confidence FROM clockgrove.actor_beliefs WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND actor_id=$4 AND belief_id=$5 AND revision=$6 AND status='active'`,
              [
                scope.tenantId,
                scope.worldId,
                scope.timelineId,
                actorId,
                reference[1],
                reference[2],
              ],
            ),
        );
        const row = result.rows[0] as { confidence: number } | undefined;
        if (row !== undefined) values[field.name] = Number(row.confidence);
      }
    }
  }
  return {
    revision,
    inputManifest: freezeCompiledPolicyInputs(values),
    eligibleActions: trace.candidates
      .filter((candidate) => candidate.excludedReason === undefined)
      .map((candidate) => candidate.action),
  };
}

function decodeBytes(bytes: Uint8Array): unknown {
  const wrapper: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (!Array.isArray(wrapper) || wrapper.length !== 2 || wrapper[0] !== CANONICAL_ENCODING_VERSION)
    throw new TypeError("Malformed policy canonical bytes");
  return decodeCanonicalNode(wrapper[1]);
}
