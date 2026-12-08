import { openConsolidation, runConsolidation } from "@clockgrove/application";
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
