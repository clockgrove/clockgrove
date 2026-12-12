import { openConsolidation, runConsolidation } from "@clockgrove/application";
import { decodeConversationSession } from "@clockgrove/contracts";
import { DEFAULT_CONSOLIDATION_POLICY } from "@clockgrove/kernel";
import {
  createModelGateway,
  InMemoryModelBudget,
  productionAliases,
  ScriptedModelProvider,
} from "@clockgrove/model-gateway";
import { expect } from "vitest";
import { consolidationSummaryRoute } from "../../src/consolidation.js";
import { fixtureConsolidation } from "../world-fixture.js";
import type { NativeWorldOwner } from "./native-harness.js";
export async function writeFixtureGuide(
  owner: NativeWorldOwner,
  actorId: string,
  proposal: object,
  cadence: number,
) {
  const scope = { ...owner.scope, actorId };
  const alias = productionAliases("consolidation.summary", "unused")[0]!;
  const provider = new ScriptedModelProvider({
    [alias.routes[0]!.id]: [
      {
        kind: "reply",
        chunks: [JSON.stringify(proposal)],
        inputTokens: 100,
        outputTokens: 100,
      },
    ],
  });
  const gateway = createModelGateway({
    aliases: [{ ...alias, routes: [alias.routes[0]!] }],
    adapters: { "vercel-ai-gateway": provider },
    budget: new InMemoryModelBudget(() => 1_000_000),
    accounting: { record: () => undefined },
  });
  await owner.withSqlClient(async (client) => {
    const ports = {
      ...fixtureConsolidation(client),
      summarize: consolidationSummaryRoute(gateway, {
        tenantId: scope.tenantId,
        worldId: scope.worldId,
        actorId,
      }),
    };
    const simulationTime =
      Number(await owner.sql("SELECT max(simulation_time) FROM clockgrove.events")) + cadence;
    const opened = await openConsolidation(ports, { scope, simulationTime });
    if (opened.status !== "opened") throw new Error(opened.status);
    const run = await runConsolidation(ports, scope, opened.job.consolidationId);
    expect(run.state, JSON.stringify(run)).toBe("committed");
  });
  return provider.calls.length;
}

export async function writeFoodGuide(
  owner: NativeWorldOwner,
  actorId: string,
  text: string,
  cites: string[],
  slot = 1,
) {
  await writeFixtureGuide(
    owner,
    actorId,
    {
      guide: {
        title: "Food advice",
        audience: { kind: "actor", actorId },
        changes: { what: "My edition", why: "My own evidence" },
      },
      sentences: [{ text, cites, confidence: 7500, limits: "Verify the dish before eating" }],
    },
    DEFAULT_CONSOLIDATION_POLICY.cadenceMs * slot,
  );
  return JSON.parse(
    await owner.sql(
      `SELECT row_to_json(v)::text FROM clockgrove.actor_document_versions v JOIN clockgrove.actor_documents d USING(tenant_id,document_id) WHERE d.actor_id='${actorId}' AND d.kind='field-guide' ORDER BY version DESC LIMIT 1`,
    ),
  );
}
export async function shareFoodGuide(owner: NativeWorldOwner, documentId: string) {
  const elder = "fixture.companion",
    kit = "fixture.keeper";
  let seq = 0;
  const session = async (actorId: string, credential: string) =>
    decodeConversationSession(
      (
        await owner.request(
          "/v1/runtime/conversations/create",
          { version: 1, ...owner.scope, actorId },
          credential,
        )
      ).body,
    ).sessionId;
  const elderSession = await session(elder, "local-reader-session"),
    kitSession = await session(kit, "outsider-session-token");
  const use = async (sessionId: string, credential: string, capability: string, input: object) => {
    const messageId = `guide-firsthand-${++seq}`;
    const response = await owner.request(
      "/v1/runtime/talk",
      {
        version: 1,
        ...owner.scope,
        sessionId,
        messageId,
        text: `fixture:use ${capability} ${JSON.stringify(input)}`,
      },
      credential,
    );
    expect(response.status).toBe(200);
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
  return { ...shared, revoke };
}
