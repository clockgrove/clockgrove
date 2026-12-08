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
  consolidationPolicyOf,
  evaluateBoundPolicy,
  freezeCompiledPolicyInputs,
  scoreUtility,
} from "@clockgrove/kernel";
import {
  type PostgreSqlClient,
  PostgreSqlPolicyBindings,
  PostgreSqlPolicyShadowRetirement,
  PostgreSqlRunRecorder,
  PostgreSqlWorldOwnerReader,
  withClientTransaction,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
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
  const store = new PostgreSqlPolicyBindings(client);
  const bindingScope = { ...scope, actorId };
  const bindings = await store.read(participant, bindingScope);
  // Latest adoption per source, with the reader's source ordering retained for deterministic selection.
  const latest = bindings.filter(
    (binding, index) => bindings[index + 1]?.source.documentId !== binding.source.documentId,
  );
  const selected = latest[0];
  if (selected === undefined) return undefined;
  let binding = selected;
  if (binding.status === "active") {
    // A comparison may have committed before retirement failed. Reconcile before any fresh
    // evaluation, including wakes outside the shadow sample; retained evaluations recover above.
    const installed = await reader.installedResources(participant, scope, "policies");
    const resources = installed.resources.map((resource) => ({
      id: resource.id,
      version: resource.version,
      value: decodeResource(resource.content, resource.path),
    }));
    await new PostgreSqlPolicyShadowRetirement(client).retireIfDisagreeing(
      bindingScope,
      binding.bindingId,
      consolidationPolicyOf(resources).distillationDisagreementCeilingBp,
    );
    const refreshed = (await store.read(participant, bindingScope)).find(
      (candidate) => candidate.bindingId === binding.bindingId,
    );
    if (refreshed === undefined) throw new Error("policy binding unavailable after reconciliation");
    binding = refreshed;
  }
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
  const { inputManifests, revision } =
    binding.status === "active"
      ? await policyWakeInputSets(client, participant, fiber, [artifact.inputs])
      : { inputManifests: [freezeCompiledPolicyInputs({})], revision: 0n };
  const evaluation = evaluateBoundPolicy(
    { status: "compiled", artifactHash: binding.artifactHash, artifact },
    binding,
    inputManifests[0]!,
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
export async function policyWakeInputSets(
  client: PostgreSqlClient,
  participant: ConversationParticipant,
  fiber: TurnFiber,
  declarations: readonly CompiledPolicyArtifact["inputs"][],
) {
  const scope = fiber.scope as RuntimeScope;
  const actorId = fiber.actorId as ObjectId;
  const stored = await new PostgreSqlWorldOwnerReader(client).hydrate(participant, scope);
  const { state } = stored.document;
  const actor = state.entities.find((entity) => entity.objectId === actorId);
  if (actor === undefined)
    return {
      revision: stored.revision,
      inputManifests: declarations.map(() => freezeCompiledPolicyInputs({})),
      eligibleActions: [],
    };
  const pack = await new PostgreSqlCommandOwner(client).behavior(participant, scope);
  const activationId = fiber.messageId.slice("activation:".length);
  const trace = scoreUtility(state, actor, state.simulationTime, pack.policy, activationId).trace;
  const beliefRefs = [
    ...new Set(
      declarations.flatMap((fields) =>
        fields.flatMap((f) => (f.kind === "belief-confidence" ? [f.beliefRef] : [])),
      ),
    ),
  ];
  const confidences = new Map<string, number>();
  if (beliefRefs.length) {
    const result = await withClientTransaction(
      client,
      { authorization: participant, begin: "BEGIN READ ONLY" },
      () =>
        client.query(
          `SELECT 'learned:'||belief_id||'@'||revision AS ref, confidence FROM clockgrove.actor_beliefs
       WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND actor_id=$4 AND status='active'
         AND belief_id=ANY($5::text[])`,
          [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            actorId,
            beliefRefs.map((ref) => ref.slice("learned:".length, ref.lastIndexOf("@"))),
          ],
        ),
    );
    for (const { ref, confidence } of result.rows as { ref: string; confidence: number }[])
      confidences.set(ref, Number(confidence));
  }
  // A single world revision and belief read serve all declarations; a moving world cannot make two
  // compatible rules appear uniquely applicable by evaluating them against different situations.
  const inputManifests = declarations.map((fields) => {
    const values: Record<string, number | boolean> = {};
    for (const field of fields) {
      if (field.kind === "need") {
        const value = trace.candidates[0]?.features[field.feature];
        if (value !== undefined)
          values[field.name] = field.feature === "uncomfortable" ? value === 10000n : Number(value);
      } else if (field.kind === "perceived") {
        const candidate = trace.candidates.find(
          (candidate) => candidate.action.targetObjectId === field.targetObjectId,
        );
        if (candidate) values[field.name] = candidate.features.perceived === 10000n;
      } else {
        const confidence = confidences.get(field.beliefRef);
        if (confidence !== undefined) values[field.name] = confidence;
      }
    }
    return freezeCompiledPolicyInputs(values);
  });
  return {
    revision: stored.revision,
    inputManifests,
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
