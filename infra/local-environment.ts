import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";

// Same grammar as scripts/world/repository.mjs, without bundling deployment tooling.
const environmentName = /^(?=.{1,31}$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;

// The model gateways a world may name and the deploy secret each one's key arrives in; mirrors
// MODEL_GATEWAYS in packages/model-gateway/src/gateways.ts (tests/infra/configuration.test.ts).
export const modelGatewayCredentials = {
  vercel: "VERCEL_AI_GATEWAY_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
} as const;
const modelGatewayNames = Object.keys(modelGatewayCredentials) as [
  keyof typeof modelGatewayCredentials,
  ...(keyof typeof modelGatewayCredentials)[],
];

const price = z.strictObject({
          input: z.number().nonnegative(),
          output: z.number().nonnegative(),
        });

// Deployment also screens these strings for secrets before publishing them.
export function playSettings(safe: z.ZodString) {
  const bringCount = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional();
  const bringLimits = z.strictObject({ perVisitor: bringCount, worldTotal: bringCount });
  const microusd = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
  const microusdRate = z.number().nonnegative().max(Number.MAX_SAFE_INTEGER);
  const checkModel = safe.refine((value) => value.trim() !== "", { message: "names no model" });
  const playerMedia = z.strictObject({
    allowanceMicrousd: microusd.optional(),
    limitMicrousd: microusd,
    rekognitionRegion: safe.pipe(z.string().regex(/^[a-z]{2}(?:-[a-z]+)+-\d$/)),
    providers: z.strictObject({
      allowUnmatchedPhotos: z.boolean().optional(),
      describe: z.strictObject({
        model: checkModel,
        inputMicrousdPerToken: microusdRate,
        outputMicrousdPerToken: microusdRate,
      }),
      transcribe: z.literal("deepgram/nova-3"),
      billing: z.strictObject({ kind: z.literal("duration"), microusdPerMinute: microusdRate }),
      judge: z.strictObject({ model: checkModel, input: microusdRate, output: microusdRate }),
    }),
  });
  return {
    modelGateway: z
      .enum(modelGatewayNames, {
        error: ({ input }) =>
          `modelGateway ${String(input).slice(0, 64)} is no model gateway: choose ${modelGatewayNames.join(" or ")}`,
      })
      .optional(),
    // "opt-out" lets the confirmable personal-detail kinds through (PERSONAL_DETAILS); absent is "on".
    personalDetails: z.enum(["on", "opt-out"]).optional(),
    // The ceiling on what the world's pack lets visitors bring (visitorPolicy.bringing); it only lowers, published as BRING_MEDIA.
    bringing: z
      .strictObject({
        level: z.enum(["off", "words", "full"]).optional(),
        photograph: bringLimits.optional(),
        recording: bringLimits.optional(),
      })
      .optional(),
    // The judge for the personal-details check, published as MODERATION_SHADOW_CONFIG.
    moderationJudge: z
      .strictObject({
        policyVersion: safe
          .pipe(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/))
          .optional(),
        modelAlias: safe,
        priceUsdPerMTok: price.optional(),
        model: safe,
        confidenceThreshold: z.number().int().min(0).max(10000).optional(),
        maxCostMicrousd: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
      })
      .optional(),
    // Prices are the operator's verified USD per million tokens.
    crisisJudge: z
      .strictObject({
        modelAlias: safe.trim().min(1),
        model: safe.trim().min(1),
        priceUsdPerMTok: price,
        maxOutputTokens: z.int().min(1).max(1_000_000),
        policyVersion: safe.trim().min(1).optional(),
        confidenceThreshold: z.int().min(0).max(10000).optional(),
        maxCostMicrousd: z.int().positive().optional(),
        deadlineMs: z.int().min(1).max(5000).optional(),
      })
      .optional(),
    playerMedia: playerMedia.optional(),
  };
}

const fields = playSettings(z.string().min(1).max(128));
const local = z.object({
  ...fields,
  crisisJudge: fields.crisisJudge.unwrap().extend({ priceUsdPerMTok: price.optional() }).optional(),
});
export type LocalEnvironment = z.infer<typeof local>;

export async function readLocalEnvironment(
  pack: string,
  name: string,
  factory: typeof import("./media-factory.js").factorySettings,
) {
  if (!environmentName.test(name)) throw new Error("Invalid --environment name");
  // Generated projects put deploy/ beside pack/. A self-contained pack owns its deployment.
  const root =
    basename(pack) === "pack" &&
    !existsSync(join(pack, "deploy")) &&
    existsSync(join(dirname(pack), "deploy"))
      ? dirname(pack)
      : pack;
  const file = join(root, "deploy/environments", name + ".json");
  try {
    const mediaFactory = factory.safeExtend({ maxInstances: z.int().positive().optional() });
    return local
      .extend({ mediaFactory: mediaFactory.optional() })
      .parse(JSON.parse(await readFile(file, "utf8")));
  } catch {
    throw new Error("Cannot read or parse local environment " + file);
  }
}
