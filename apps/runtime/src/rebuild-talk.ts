import {
  type ArtifactStore,
  type GenesisBirth,
  promptDisclosure,
  type RuntimeAuthorizationContext,
  renderPrompt,
} from "@clockgrove/application";
import {
  type BrowserScope,
  DISCLOSURE_POLICY_TYPE,
  decodeDisclosurePolicy,
} from "@clockgrove/contracts";
import {
  type PostgreSqlClient,
  PostgreSqlContextManifests,
  PostgreSqlConversationStore,
  withClientTransaction,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { CRISIS_STEERING_PREFIX, talkPolicyInstructions } from "./actor-model.js";
import { crisisReferralWorldPolicyOf } from "./crisis-referral.js";
import type { RerunSource } from "./rerun-source.js";

export async function rebuildTalk(
  client: PostgreSqlClient,
  artifacts: ArtifactStore,
  authorization: RuntimeAuthorizationContext,
  scope: BrowserScope,
  source: Extract<RerunSource, { feature: "talk" }>,
  birth: GenesisBirth,
): Promise<typeof source.request | null> {
  const found = await withClientTransaction(client, { authorization }, async () => {
    const context = await new PostgreSqlContextManifests(client).find(scope, {
      runId: source.runId,
    });
    if (!context?.participant) return null;
    const { rows } = await client.query(
      `SELECT persona_id FROM clockgrove.conversation_participants
        WHERE tenant_id = $1 AND session_id = $2 AND principal_id = $3`,
      [scope.tenantId, context.manifest.sessionId, authorization.principalId],
    );
    const persona = rows[0] as { persona_id: string } | undefined;
    return { manifest: context.manifest, personaId: persona?.persona_id };
  });
  if (!found) return null;
  const { manifest, personaId } = found;
  const actor = birth.state.entities.find((entity) => entity.objectId === manifest.actorId);
  const [message] = source.request.messages;
  if (!actor || !message || source.request.messages.length !== 1) return null;
  const policies = birth.resources
    .filter(({ kind }) => kind === "policies")
    .map(({ bytes, path }) => decodeResource(bytes, path));
  const declaration = policies.find(
    (policy) =>
      typeof policy === "object" &&
      policy !== null &&
      "type" in policy &&
      policy.type === DISCLOSURE_POLICY_TYPE,
  );
  const disclosure =
    declaration === undefined
      ? undefined
      : decodeDisclosurePolicy(declaration).actors.find(
          ({ actorId }) => actorId === manifest.actorId,
        );
  const replay = await new PostgreSqlConversationStore(client, artifacts).replayContext(
    authorization,
    scope,
    manifest,
    { style: actor.personality?.communicationStyle, disclosure },
  );
  if (!replay?.rebuilt) return null;
  // The first JSON line after the catalog is the governed prompt. Evidence and scene-dependent
  // framing stay frozen at the model step, even across later turns and journal writes.
  const start = message.cachePrefix ? message.cachePrefix.text + 2 : 0;
  const [line] = message.text.slice(start).split("\n", 1);
  if (!line?.startsWith("{")) return null;
  const { model, sessionId, caretakerMessages, withheld } = JSON.parse(line) as {
    model: string;
    sessionId: string;
    caretakerMessages: number;
    withheld?: number;
  };
  const header = { model, sessionId, caretakerMessages };
  // A zero count can be the only evidence of a disclosure declaration in the original prompt.
  const original =
    withheld === 0 && replay.context.withheld === undefined
      ? { ...replay.context, withheld: 0 }
      : replay.context;
  if (renderPrompt(header, original) !== line) return null;
  const rebuilt = renderPrompt(header, replay.rebuilt);
  // Keep the recorded referral decision. Only the instructions for that decision change.
  const referral = source.request.system.indexOf(CRISIS_STEERING_PREFIX);
  const steering = referral < 0 ? undefined : crisisReferralWorldPolicyOf(policies)?.steering;
  const system = referral < 0 ? source.request.system : source.request.system.slice(0, referral);
  const instructions = talkPolicyInstructions(promptDisclosure(line), undefined, personaId);
  if (!system.endsWith(instructions)) return null;
  return {
    ...source.request,
    system:
      system.slice(0, system.length - instructions.length) +
      talkPolicyInstructions(promptDisclosure(rebuilt), steering, personaId),
    messages: [
      {
        ...message,
        text: message.text.slice(0, start) + rebuilt + message.text.slice(start + line.length),
      },
    ],
  };
}
