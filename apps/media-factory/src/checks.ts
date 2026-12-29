// The upload part's checks and their providers. `main.ts` imports this module only for a desk with
// uploads on, so a desk without them loads none of Rekognition, Anthropic, Deepgram or the judge.
import {
  AiSdkDecisionAdapter,
  createModelGateway,
  decisionAlias,
  InMemoryModelBudget,
} from "@clockgrove/model-gateway";
import { anthropicDescriber } from "./adapters/anthropic.js";
import { gatewayJudge } from "./adapters/judge.js";
import { rekognitionClassifier } from "./adapters/rekognition.js";
import { gatewayTranscriber } from "./adapters/transcription.js";
import type { TranscriptionBilling } from "./settings.js";

interface TokenPrice {
  readonly inputMicrousdPerToken: number;
  readonly outputMicrousdPerToken: number;
}

/** The upload part's checks: every one of them, each with its provider's key. */
export interface UploadsConfig {
  readonly allowUnmatchedPhotos?: boolean;
  readonly aws: {
    readonly region: string;
    readonly accessKeyId: string;
    readonly secretAccessKey: string;
    readonly sessionToken?: string;
  };
  readonly describe: { readonly apiKey: string; readonly model: string } & TokenPrice;
  readonly transcribe: {
    readonly apiKey: string;
    readonly model: string;
    readonly billing: TranscriptionBilling;
  };
  readonly judge: {
    readonly apiKey: string;
    readonly model: string;
    readonly priceUsdPerMTok: { readonly input: number; readonly output: number };
  };
}

import type { Describer, ImageClassifier, Judge, Transcriber } from "./ports.js";
import { MEDIA_WORDS_POLICY } from "./words.js";

export interface UploadChecks {
  readonly classifier: ImageClassifier;
  readonly describer: Describer;
  readonly transcriber: Transcriber;
  readonly decider: Judge;
}

/** Builds every check an upload passes through; none can be left out. */
export function uploadChecks(config: UploadsConfig, worldId: string): UploadChecks {
  return {
    classifier: rekognitionClassifier({
      region: config.aws.region,
      credentials: {
        accessKeyId: config.aws.accessKeyId,
        secretAccessKey: config.aws.secretAccessKey,
        ...(config.aws.sessionToken === undefined ? {} : { sessionToken: config.aws.sessionToken }),
      },
    }),
    describer: anthropicDescriber({
      apiKey: config.describe.apiKey,
      model: config.describe.model,
      inputMicrousdPerToken: config.describe.inputMicrousdPerToken,
      outputMicrousdPerToken: config.describe.outputMicrousdPerToken,
    }),
    transcriber: gatewayTranscriber({
      apiKey: config.transcribe.apiKey,
      model: config.transcribe.model,
      billing: config.transcribe.billing,
    }),
    decider: uploadJudge(config.judge, worldId),
  };
}
export function uploadJudge(
  judge: UploadsConfig["judge"],
  worldId: string,
  actualOnly = false,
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
      "vercel-ai-gateway": new AiSdkDecisionAdapter((reference) =>
        reference === "AI_GATEWAY_API_KEY" ? judge.apiKey : undefined,
      ),
    },
    // The desk's own budget is the limit; the gateway's only stops a call past one reservation.
    budget: new InMemoryModelBudget(() => Number.MAX_SAFE_INTEGER),
    accounting: {
      record() {
        throw new Error("The desk makes decision calls only");
      },
      recordDecision() {},
    },
  });
  return gatewayJudge(
    gateway,
    { tenantId: worldId, worldId, actorId: actualOnly ? "media-factory" : "media-desk" },
    { maxCostMicrousd: MEDIA_WORDS_POLICY.maxCostMicrousd, actualOnly },
  );
}
