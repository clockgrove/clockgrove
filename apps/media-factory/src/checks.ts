import {
  AiSdkDecisionAdapter,
  createModelGateway,
  decisionAlias,
  InMemoryModelBudget,
} from "@clockgrove/model-gateway";
import { gatewayJudge } from "./adapters/judge.js";

interface JudgeConfig {
  readonly apiKey: string;
  readonly model: string;
  readonly priceUsdPerMTok: { readonly input: number; readonly output: number };
}

import type { Describer, ImageClassifier, Judge, Transcriber } from "./ports.js";
import { MEDIA_WORDS_POLICY } from "./words.js";

export interface UploadChecks {
  readonly classifier: ImageClassifier;
  readonly describer: Describer;
  readonly transcriber: Transcriber;
  readonly decider: Judge;
}

export function uploadJudge(
  judge: JudgeConfig,
  worldId: string,
  failure?: (error: unknown) => void,
): Judge {
  const judgeAlias = decisionAlias({
    alias: MEDIA_WORDS_POLICY.modelAlias,
    model: judge.model,
    credential: "AI_GATEWAY_API_KEY",
    priceUsdPerMTok: judge.priceUsdPerMTok,
    maxCostMicrousd: MEDIA_WORDS_POLICY.maxCostMicrousd,
  });
  const gateway = createModelGateway({
    aliases: [],
    adapters: {},
    decisionAliases: [judgeAlias],
    decisionAdapters: {
      "vercel-ai-gateway": new AiSdkDecisionAdapter(
        (reference) => (reference === "AI_GATEWAY_API_KEY" ? judge.apiKey : undefined),
        // The gateway reduces several distinct HTTP errors to unavailable.
        async (input, init) => {
          const response = await fetch(input, init).catch((error: unknown) => {
            failure?.(error);
            throw error;
          });
          if (!response.ok) failure?.(response);
          return response;
        },
      ),
    },
    // The world sets the budget. The gateway limits each call to its reservation.
    budget: new InMemoryModelBudget(() => Number.MAX_SAFE_INTEGER),
    accounting: {
      record() {
        throw new Error("The factory makes decision calls only");
      },
      recordDecision() {},
    },
  });
  return gatewayJudge(
    gateway,
    { tenantId: worldId, worldId, actorId: "media-factory" },
    { maxCostMicrousd: MEDIA_WORDS_POLICY.maxCostMicrousd, actualOnly: true },
  );
}
