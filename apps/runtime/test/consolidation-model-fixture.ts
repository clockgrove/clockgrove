import {
  createModelGateway,
  InMemoryModelBudget,
  productionAliases,
  ScriptedModelProvider,
} from "@clockgrove/model-gateway";

/** Serve the supplied JSON replies through the production consolidation summary route in order. */
export function scriptedSummaryGateway(...replies: readonly unknown[]) {
  const alias = productionAliases("consolidation.summary", "unused")[0]!;
  const route = alias.routes[0]!;
  const provider = new ScriptedModelProvider({
    [route.id]: replies.map((reply) => ({
      kind: "reply",
      chunks: [JSON.stringify(reply)],
      inputTokens: 100,
      outputTokens: 100,
    })),
  });
  const gateway = createModelGateway({
    aliases: [{ ...alias, routes: [route] }],
    adapters: { "vercel-ai-gateway": provider },
    budget: new InMemoryModelBudget(() => 1_000_000),
    accounting: { record: () => undefined },
  });
  return { gateway, provider };
}
