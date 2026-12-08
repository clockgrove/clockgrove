import {
  type ArtifactStore,
  CAPABILITY_REGISTRY,
  type ConversationParticipant,
  type StoredCommandProposal,
  type TurnFiber,
  type TurnToolCall,
} from "@clockgrove/application";
import {
  decodeCapturedWeatherRead,
  decodeExternalObservationPolicy,
  EXTERNAL_OBSERVATION_POLICY_TYPE,
} from "@clockgrove/contracts";
import {
  PostgreSqlActivations,
  PostgreSqlBranchTimelines,
  type PostgreSqlClient,
  PostgreSqlConversationStore,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";

/** Read one declared public-scene observation from the pack pinned at this fork. */
export async function readPreviewWeather(
  client: PostgreSqlClient,
  artifacts: ArtifactStore,
  fiber: TurnFiber,
  call: TurnToolCall,
  participant: ConversationParticipant,
  grants: readonly string[],
  proposal: StoredCommandProposal,
) {
  const { scope, actorId } = fiber;
  const { calls } = await new PostgreSqlConversationStore(client, artifacts).researchState(
    participant,
    fiber,
  );
  const waiting = calls.at(-1);
  if (
    waiting?.status !== "waiting" ||
    waiting.callId !== call.callId ||
    waiting.effectId !== call.effectId ||
    waiting.capability !== proposal.capability
  )
    return undefined;
  const used = calls.filter(
    (entry) =>
      entry.capability === proposal.capability &&
      (entry.status === "succeeded" || entry.code === "captured_preview_read"),
  ).length;
  const decision = CAPABILITY_REGISTRY.grantsFor(grants).authorize(
    proposal,
    new Map([[proposal.capability, used]]),
  );
  if (
    !decision.accepted ||
    typeof decision.input !== "object" ||
    decision.input === null ||
    !("capturedWeather" in decision.input)
  )
    return undefined;
  const wanted = decodeCapturedWeatherRead(decision.input.capturedWeather);
  const revoked = await new PostgreSqlActivations(client).revokedCapabilities({
    scope,
    actorId,
    participant,
  });
  if (revoked.includes(proposal.capability)) return undefined;
  const cut = await new PostgreSqlBranchTimelines(client, {
    artifacts,
    decodeResource,
  }).readHistoryCut(participant, scope);
  if (!cut) return undefined;
  const installed = await new PostgreSqlWorldOwnerReader(client).installedResources(
    participant,
    scope,
    "policies",
  );
  if (
    installed.packId !== cut.packId ||
    installed.packVersion !== cut.packVersion ||
    installed.contentHash !== cut.packContentHash
  )
    return undefined;
  for (const resource of installed.resources) {
    const value = decodeResource(resource.content, resource.path);
    if (
      typeof value !== "object" ||
      !value ||
      !("type" in value) ||
      value.type !== EXTERNAL_OBSERVATION_POLICY_TYPE
    )
      continue;
    const capture = decodeExternalObservationPolicy(value).previewCapture;
    if (
      capture?.actorId === actorId &&
      capture.spaceId === scope.spaceId &&
      capture.report.sourceId === wanted.sourceId &&
      capture.report.adapterId === wanted.adapterId &&
      capture.report.observedAt === wanted.observedAt
    ) {
      return {
        report: capture.report,
        packId: cut.packId,
        packVersion: cut.packVersion,
        packContentHash: cut.packContentHash,
        resourceHash: resource.sha256,
      };
    }
  }
  return undefined;
}
