import { openConsolidation, runConsolidation } from "@clockgrove/application";
import type { FieldGuideProposal } from "@clockgrove/contracts";
import { DEFAULT_BELIEF_POLICY, DEFAULT_CONSOLIDATION_POLICY } from "@clockgrove/kernel";
import { PostgreSqlConsolidationStore } from "@clockgrove/persistence";
import { expect } from "vitest";
import { consolidationSummaryRoute } from "../../src/consolidation.js";
import { scriptedSummaryGateway } from "../consolidation-model-fixture.js";
import type { NativeWorldOwner } from "./native-harness.js";

export async function writeFieldGuideEdition(
  owner: NativeWorldOwner,
  actorId: string,
  proposal: FieldGuideProposal,
  index: number,
) {
  const scope = { ...owner.scope, actorId };
  const { gateway, provider } = scriptedSummaryGateway(proposal);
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
