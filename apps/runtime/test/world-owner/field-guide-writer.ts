import { openConsolidation, runConsolidation } from "@clockgrove/application";
import { decodeConversationSession, decodeTalkReceipt } from "@clockgrove/contracts";
import {
  createModelGateway,
  InMemoryModelBudget,
  productionAliases,
  ScriptedModelProvider,
  type ScriptedStep,
} from "@clockgrove/model-gateway";
import { expect } from "vitest";
import { consolidationSummaryRoute, withConsolidationPorts } from "../../src/consolidation.js";
import type { NativeWorldOwner } from "./native-harness.js";

export function partitionTime(owner: NativeWorldOwner) {
  return owner.sql(
    `SELECT simulation_time FROM clockgrove.partition_states WHERE timeline_id='${owner.scope.timelineId}'`,
  );
}

export async function writeFixtureGuide(
  owner: NativeWorldOwner,
  actorId: string,
  proposal: object,
  cadence = 0,
) {
  const { provider, summarize } = scriptedGuideSummary(owner, actorId, [
    {
      kind: "reply",
      chunks: [JSON.stringify(proposal)],
      inputTokens: 100,
      outputTokens: 100,
    },
  ]);
  await consolidate(owner, actorId, summarize, cadence);
  return provider.calls.length;
}

export function consolidate(
  owner: NativeWorldOwner,
  actorId: string,
  summarize?: ReturnType<typeof consolidationSummaryRoute>,
  offset = 0,
) {
  const scope = { ...owner.scope, actorId };
  return withConsolidationPorts(
    { PROVIDER_ENVIRONMENT: "local" },
    owner.withSqlClient,
    scope,
    undefined,
    async (installed) => {
      const ports = { ...installed, summarize };
      const simulationTime = Number(await partitionTime(owner)) + offset;
      const opened = await openConsolidation(ports, { scope, simulationTime });
      if (opened.status !== "opened") throw new Error(opened.status);
      const run = await runConsolidation(ports, scope, opened.job.consolidationId);
      expect(run.state, JSON.stringify(run)).toBe("committed");
      return opened.job.consolidationId;
    },
  );
}

export async function writeFoodGuide(
  owner: NativeWorldOwner,
  actorId: string,
  text: string,
  cites: string[],
) {
  await writeFixtureGuide(owner, actorId, {
    guide: {
      title: "Food advice",
      audience: { kind: "actor", actorId },
      changes: { what: "My edition", why: "My own evidence" },
    },
    sentences: [{ text, cites, confidence: 7500, limits: "Verify the dish before eating" }],
  });
  return JSON.parse(
    await owner.sql(
      `SELECT row_to_json(v)::text FROM clockgrove.actor_document_versions v JOIN clockgrove.actor_documents d USING(tenant_id,document_id) WHERE d.timeline_id='${owner.scope.timelineId}' AND d.actor_id='${actorId}' AND d.kind='field-guide' ORDER BY version DESC LIMIT 1`,
    ),
  );
}
export async function shareFoodGuide(owner: NativeWorldOwner, documentId: string) {
  const elder = "fixture.companion",
    kit = "fixture.keeper";
  let seq = 0;
  const disclosures: { mode: string | null; label: string | null }[] = [];
  const post = (route: string, body: object, credential: string) =>
    owner.request(`/v1/runtime/${route}`, { version: 1, ...owner.scope, ...body }, credential);
  const session = async (actorId: string, credential: string) =>
    decodeConversationSession((await post("conversations/create", { actorId }, credential)).body)
      .sessionId;
  const elderSession = await session(elder, "local-reader-session"),
    kitSession = await session(kit, "outsider-session-token");
  const use = async (sessionId: string, credential: string, capability: string, input: object) => {
    const messageId = `guide-firsthand-${++seq}`;
    const text = `fixture:use ${capability} ${JSON.stringify(input)}`;
    const response = await post("talk", { sessionId, messageId, text }, credential);
    expect(response.status).toBe(200);
    const { reply, session: conversation } = decodeTalkReceipt(response.body);
    disclosures.push({ mode: reply.voiceMode, label: conversation.disclosure ?? null });
    const result = JSON.parse(
      await owner.sql(
        `SELECT json_build_object('status',s.status,'result',s.capability_evidence->'result')::text FROM clockgrove.run_steps s JOIN clockgrove.agent_runs r USING(tenant_id,run_id) WHERE r.input_message_id='${messageId}' AND s.kind='world_command_proposal'`,
      ),
    );
    expect(result.status, JSON.stringify(result)).toBe("succeeded");
    return result.result;
  };
  // Establish the author’s activation policy before sharing (guide_session_actor).
  await use(elderSession, "local-reader-session", "subscription.create", {
    eventType: "ClockPolicyChanged",
    input: "Notice a clock policy change.",
  });
  const shared = await use(elderSession, "local-reader-session", "guide.share", {
    documentId,
    version: 1,
    audienceActorIds: [kit],
    recipientActorIds: [kit],
  });
  await use(kitSession, "outsider-session-token", "guide.read", {
    documentId,
    version: 1,
  });
  const revoke = () =>
    use(elderSession, "local-reader-session", "guide.revoke", { shareId: shared.shareId });
  return { ...shared, revoke, disclosures };
}

export function scriptedGuideSummary(
  owner: NativeWorldOwner,
  actorId: string,
  steps: readonly ScriptedStep[],
) {
  const alias = productionAliases("consolidation.summary", "unused")[0]!;
  const provider = new ScriptedModelProvider({ [alias.routes[0]!.id]: steps });
  const gateway = createModelGateway({
    aliases: [{ ...alias, routes: [alias.routes[0]!] }],
    adapters: { "vercel-ai-gateway": provider },
    budget: new InMemoryModelBudget(() => 1_000_000),
    accounting: { record: () => undefined },
  });
  const summarize = consolidationSummaryRoute(gateway, { ...owner.scope, actorId });
  return { summarize, provider };
}
