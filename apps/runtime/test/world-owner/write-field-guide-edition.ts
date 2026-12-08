import { openConsolidation, runConsolidation } from "@clockgrove/application";
import type { FieldGuideProposal } from "@clockgrove/contracts";
import { DEFAULT_BELIEF_POLICY, DEFAULT_CONSOLIDATION_POLICY } from "@clockgrove/kernel";
import {
  createModelGateway,
  InMemoryModelBudget,
  productionAliases,
  ScriptedModelProvider,
} from "@clockgrove/model-gateway";
import { PostgreSqlConsolidationStore } from "@clockgrove/persistence";
import { expect } from "vitest";
import { consolidationSummaryRoute } from "../../src/consolidation.js";
import type { NativeWorldOwner } from "./native-harness.js";

export async function writeFieldGuideEdition(
  owner: NativeWorldOwner,
  actorId: string,
  proposal: FieldGuideProposal,
  index: number,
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
      store: new PostgreSqlConsolidationStore(client),
      policy: DEFAULT_CONSOLIDATION_POLICY,
      beliefPolicy: DEFAULT_BELIEF_POLICY,
      decider: undefined,
      summarize: consolidationSummaryRoute(gateway, {
        tenantId: scope.tenantId,
        worldId: scope.worldId,
        actorId,
      }),
    };
    const simulationTime =
      Number(await owner.sql("SELECT max(simulation_time) FROM clockgrove.events")) +
      index * DEFAULT_CONSOLIDATION_POLICY.cadenceMs;
    const opened = await openConsolidation(ports, { scope, simulationTime });
    if (opened.status !== "opened") throw new Error(opened.status);
    const result = await runConsolidation(ports, scope, opened.job.consolidationId);
    expect(result.state).toBe("committed");
  });
  expect(provider.calls).toHaveLength(1);
}
