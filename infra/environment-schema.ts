import { z } from "zod";
import { assertNoSecretValues } from "../scripts/check-secrets.mjs";
import {
  gatewayPrefix,
  resourcePrefix as worldResourcePrefix,
  environmentName as worldEnvironmentName,
} from "../scripts/world/repository.mjs";
import { deployedFactory, readerBudget, readerBudgetError } from "./media-factory.ts";
import { mcpAppsSetting } from "./mcp-apps-schema.ts";

// `local` and `ci` are Clockgrove's no-account modes; any other name belongs to a world repository.
const environmentName = z.union([
  z.enum(["local", "ci"]),
  z.string().regex(/^[a-z][a-z0-9-]{0,30}$/),
]);
const safe = z
  .string()
  .min(1)
  .max(128)
  .superRefine((value, context) => {
    try {
      assertNoSecretValues(value);
    } catch {
      context.addIssue({ code: "custom", message: "secret-shaped value" });
    }
  });
// Cloudflare's name limit for Workers and R2 buckets, held for every resource name. A name over it
// is refused, never truncated.
export const nameLimit = 63;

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
const name = safe.pipe(
  z
    .string()
    .regex(/^[a-z][a-z0-9-]+$/)
    .refine((value) => value.length <= nameLimit, {
      message: `longer than ${nameLimit} characters, Cloudflare's limit for Worker and R2 bucket names`,
    }),
);
// An AI Gateway id: Cloudflare's own id pattern (`aig_config_id`: runs of `[a-z0-9_]` joined by
// single hyphens, at most 64 characters), so it holds no `--` (scripts/world/repository.mjs,
// gatewayPrefix).
const gatewayId = safe.pipe(
  z
    .string()
    .regex(/^[a-z][a-z0-9_]*(?:-[a-z0-9_]+)*$/, {
      message: "not an AI Gateway id: lower-case letters, digits and `_` in runs joined by single hyphens",
    })
    .refine((value) => value.length <= nameLimit, {
      message: `longer than ${nameLimit} characters, Cloudflare's limit for Worker and R2 bucket names`,
    }),
);
const reserved = ["local", "ci"];
// Every name a deploy owns starts with the (world, environment) pair's prefix
// (scripts/world/repository.mjs, resourcePrefix).
export const resourcePrefix: (world: string | undefined, environment: string) => string = worldResourcePrefix;
// The longest name OpenTofu derives from the prefix itself (infra/opentofu/main.tf).
const derivedSuffixes = ["rate-limit", "waf", "media-desk"];
const domain = safe.pipe(z.string().regex(/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/));
const queue = z.strictObject({ name, deadLetter: name });
const bringCount = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional();
const bringLimits = z.strictObject({ perVisitor: bringCount, worldTotal: bringCount });
// The media desk's parts (apps/media-desk/src/main.ts, DESK_PARTS), turned on separately.
export const mediaDeskParts = ["pictures", "uploads", "making"] as const;
const microusd = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const microusdRate = z.number().nonnegative().max(Number.MAX_SAFE_INTEGER);
// A model's name in the desk's settings: the desk refuses a blank one at its start.
const deskModel = safe.refine((value) => value.trim() !== "", { message: "names no model" });
// The reader when `making.reader` names none; mirrors DEFAULT_READER in apps/media-desk/src/ports.ts
// (tests/infra/media-desk.journey.test.ts).
export const mediaDeskDefaultReader = "google/gemini-3-flash";
const makingRoute = z.strictObject({ model: deskModel, maxMicrousd: microusd });
// The least a radio play's line check may cost; mirrors MIN_CHECK_MICROUSD in
// apps/media-desk/src/main.ts (tests/infra/media-desk.journey.test.ts).
export const mediaDeskMinCheckMicrousd = 544;
const tokenPrice = z.strictObject({
  inputMicrousdPerToken: microusdRate,
  outputMicrousdPerToken: microusdRate,
});
const manifestShape = z.strictObject({
    environment: environmentName,
    resources: z.strictObject({
      worker: name,
      queues: z.strictObject({
        worldReactions: queue,
        cognitiveIndexing: queue,
        externalEffects: queue,
      }),
      buckets: z.strictObject({
        artifacts: name,
        assets: name,
        backups: name,
        // The media desk's bucket (docs/runbooks/media-desk-deploy.md): uploads and making keep
        // files there. It stays when the desk is turned off; a deploy never deletes it.
        mediaDesk: name.optional(),
      }),
      hyperdrive: name,
      // Workers Analytics Engine dataset; Wrangler binds it and the first write creates it.
      analytics: name,
      aiGateway: gatewayId,
      serviceToken: name,
      turnstile: name,
      database: z.strictObject({
        project: name,
        branch: name,
        database: name,
        roles: z.strictObject({
          migrations: z.literal("clockgrove_migrator"),
          runtime: z.literal("clockgrove_runtime"),
          support: z.literal("clockgrove_support"),
          backup: z.literal("clockgrove_backup"),
          management: z.literal("clockgrove_management_reader"),
          worldAuthorization: z.literal("clockgrove_world_reader"),
          guestAdmission: z.literal("clockgrove_guest_admission"),
          mcpSecrets: z.literal("clockgrove_mcp_secrets").optional(),
          researchExecutor: z.literal("clockgrove_research_executor").optional(),
        }),
        region: z.enum(["aws-us-west-2"]),
      }),
    }),
    authentication: z.strictObject({
      providerEnvironment: environmentName,
      /** The token issuers the world trusts (issue 669); a shared key's value is a secret. */
      trustedIssuers: z.array(
        z.strictObject({
          kind: z.enum(["oidc", "shared-key"]),
          issuer: safe.pipe(z.url({ protocol: /^https$/ })),
          audience: safe,
          /** Engine fact → the claim's name in this issuer's tokens. */
          claims: z
            .strictObject({
              role: safe.optional(),
              ageVerified: safe.optional(),
              region: safe.optional(),
              media: safe.optional(),
            })
            .optional(),
          /** `service` when the issuer mints a game backend's own credential; a person's by default. */
          callerKind: z.enum(["person", "service"]).optional(),
        }),
      )
        // The runtime refuses a list naming one issuer twice, and then trusts no issuer at all.
        .refine((list) => new Set(list.map(({ issuer }) => issuer)).size === list.length, {
          message: "each trusted issuer is named once",
        }),
      /**
       * The browser origins whose pages may read the runtime's answers (CORS); a native client needs
       * none. Each is an exact origin, as the runtime compares it, or the runtime trusts none.
       */
      clientOrigins: z.array(
        safe.refine(
          (value) =>
            URL.canParse(value) &&
            new URL(value).origin === value &&
            (value.startsWith("https://") || /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(value)),
          { message: "an exact https origin, or http on localhost" },
        ),
      ),
      /**
       * The safety rules the world enables (`SAFETY_RULES`); the names are `SAFETY_RULES` in
       * `packages/application/src/safety-rules.ts`. An unknown name refuses what a rule covers.
       */
      safetyRules: z
        .array(z.enum(["adults-only-free-text-chat"]))
        .refine((list) => new Set(list).size === list.length, {
          message: "each safety rule is named once",
        }),
      /**
       * The validation deployment's test owner: the deploy provisions the fixture world and links
       * this identity of one of the world's `shared-key` issuers to its owner. Required for staging;
       * absent elsewhere, the deploy provisions no world.
       */
      testOwner: z.strictObject({ issuer: safe, subject: safe }).optional(),
    }),
    domains: z.strictObject({ runtime: domain, dnsTarget: domain }),
    // Public account and zone identifiers are routing metadata, never credentials.
    safeIds: z.strictObject({
      cloudflareAccountId: z.string().regex(/^[a-f0-9]{32}$/),
      cloudflareZoneId: z.string().regex(/^[a-f0-9]{32}$/),
    }),
    retention: z.strictObject({
      queueSeconds: z.number().int().min(60).max(1209600),
      databaseSeconds: z.number().int().min(0).max(2592000),
      artifactDays: z.number().int().min(1).max(3650),
    }),
    budgets: z.strictObject({
      modelMonthlyUsd: z.number().nonnegative().max(10000),
      requestsPerMinute: z.number().int().min(1).max(10000),
      databaseMinCu: z.number().min(0.25).max(16),
      databaseMaxCu: z.number().min(0.25).max(16),
    }),
    // When true a deploy recreates a database that holds another clockgrove schema:
    // for worlds whose data players do not keep (docs/runbooks/database.md).
    disposableData: z.boolean().optional(),
    compatibilityDate: z.iso.date(),
    modelAliases: z.strictObject({
      default: z.enum(["fixture", "interactive-standard"]),
      background: z.enum(["fixture", "background-standard"]),
    }),
    // Absent keeps the Vercel AI Gateway; the key is a deploy secret, never a value here.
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
    // The MCP App packages the world includes (docs/protocols/mcp/apps.md), published as MCP_APPS.
    mcpApps: mcpAppsSetting.optional(),
    // The judge for the personal-details check, published as MODERATION_SHADOW_CONFIG.
    moderationJudge: z
      .strictObject({
        policyVersion: safe.pipe(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/)).optional(),
        modelAlias: safe,
        model: safe,
        confidenceThreshold: z.number().int().min(0).max(10000).optional(),
        maxCostMicrousd: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
      })
      .optional(),
    // The dedicated GroveIndex origin. Identity comes from the provisioned pack.
    mediaSearch: safe
      .refine(
        (value) => value.startsWith("https://") && URL.canParse(value) && new URL(value).origin === value,
        "expected an exact https origin",
      )
      .optional(),
    // The optional media desk the world's deploy runs beside it (docs/runbooks/media-desk-deploy.md);
    // absent deploys nothing for it. Its keys, address and container are the deploy's.
    mediaFactory: deployedFactory.optional(),
    mediaDesk: z
      .strictObject({
        parts: z
          .array(z.enum(mediaDeskParts))
          .min(1)
          .refine((list) => new Set(list).size === list.length, {
            message: "each part is named once",
          }),
        // What uploads and making may spend, in µUSD; there is no default.
        budgetMicrousd: microusd.optional(),
        making: z
          .strictObject({
            painter: makingRoute,
            sound: makingRoute,
            reader: z.strictObject({ model: deskModel.optional(), maxMicrousd: microusd }).refine(readerBudget, readerBudgetError),
            // The radio play's speech and line check: the most per line, both or neither.
            speech: z.strictObject({ maxMicrousd: microusd }).optional(),
            check: z.strictObject({ maxMicrousd: microusd.min(mediaDeskMinCheckMicrousd) }).optional(),
          })
          .optional(),
        uploads: z
          .strictObject({
            allowUnmatchedPhotos: z.boolean().optional(),
            rekognitionRegion: safe.pipe(z.string().regex(/^[a-z]{2}(?:-[a-z]+)+-\d$/)),
            describeModel: deskModel,
            describePrice: tokenPrice,
            transcribeModel: deskModel,
            transcribeBilling: z.union([
              z.strictObject({ kind: z.literal("duration"), microusdPerMinute: microusdRate }),
              tokenPrice.extend({ kind: z.literal("tokens") }),
            ]),
            judgeModel: deskModel,
            judgePriceUsdPerMtok: z.strictObject({ input: microusdRate, output: microusdRate }),
          })
          .optional(),
      })
      .optional(),
  });
type MediaDeskPart = (typeof mediaDeskParts)[number];
/**
 * The secrets the owner supplies to the deploy for the desk, each with the parts that use it and its
 * name in the desk's own environment (apps/media-desk/docs/media-desk.md). The desk's and the world's
 * signing keys are the deploy's own and never supplied.
 */
export const mediaDeskSecrets = {
  MEDIA_DESK_OWNER_TOKEN: { parts: mediaDeskParts, desk: "MEDIA_DESK_OWNER_TOKEN" },
  MEDIA_DESK_STORE_ACCESS_KEY_ID: { parts: ["uploads", "making"], desk: "MEDIA_DESK_STORE_ACCESS_KEY_ID" },
  MEDIA_DESK_STORE_SECRET_ACCESS_KEY: {
    parts: ["uploads", "making"],
    desk: "MEDIA_DESK_STORE_SECRET_ACCESS_KEY",
  },
  MEDIA_DESK_AI_GATEWAY_API_KEY: { parts: ["uploads", "making"], desk: "AI_GATEWAY_API_KEY" },
  MEDIA_DESK_AWS_ACCESS_KEY_ID: { parts: ["uploads"], desk: "AWS_ACCESS_KEY_ID" },
  MEDIA_DESK_AWS_SECRET_ACCESS_KEY: { parts: ["uploads"], desk: "AWS_SECRET_ACCESS_KEY" },
  MEDIA_DESK_ANTHROPIC_API_KEY: { parts: ["uploads"], desk: "ANTHROPIC_API_KEY" },
  MEDIA_DESK_OPENAI_API_KEY: { parts: ["uploads"], desk: "OPENAI_API_KEY" },
} as const satisfies Record<string, { parts: readonly MediaDeskPart[]; desk: string }>;
/** The desk's secrets a world's parts need, by name. */
export const mediaDeskSecretNames = (parts: readonly MediaDeskPart[]) =>
  Object.entries(mediaDeskSecrets)
    .filter(([, secret]) => secret.parts.some((part) => parts.includes(part)))
    .map(([secretName]) => secretName);
const partList = (parts: readonly MediaDeskPart[]) =>
  parts.length === 1 ? `the ${parts[0]} part` : `the ${parts.join(" and ")} parts`;
/**
 * Each missing or wrong media desk setting, with the parts that need it or the part it belongs to.
 * Settings only: the desk's secrets are checked against the deploy's environment
 * (scripts/ci/media-desk-deploy.mjs, mediaDeskPreflight).
 */
export function mediaDeskIssues(manifest: z.infer<typeof manifestShape>) {
  const desk = manifest.mediaDesk;
  if (desk === undefined) return [];
  const on = (part: MediaDeskPart) => desk.parts.includes(part);
  const paid = (["uploads", "making"] as const).filter(on);
  const issues: { path: string[]; message: string }[] = [];
  const issue = (field: string, message: string) =>
    issues.push({ path: ["mediaDesk", field], message });
  if (paid.length > 0 && desk.budgetMicrousd === undefined)
    issue("budgetMicrousd", `missing: a media budget in µUSD, for ${partList(paid)}; there is no default`);
  if (paid.length === 0 && desk.budgetMicrousd !== undefined)
    issue("budgetMicrousd", "set only with uploads or making on: drawn pictures spend nothing");
  for (const part of ["making", "uploads"] as const) {
    if (on(part) && desk[part] === undefined) issue(part, `missing: ${partList([part])} needs its settings`);
    if (!on(part) && desk[part] !== undefined) issue(part, `set only with ${partList([part])} on`);
  }
  const reader = desk.making?.reader.model ?? mediaDeskDefaultReader;
  if (on("making") && desk.making?.painter.model === reader)
    issue("making", `the making part's reader must be a different model from its painter; both are ${reader}`);
  if (desk.making && (desk.making.speech === undefined) !== (desk.making.check === undefined))
    issue("making", "the making part's speech and check come together or not at all");
  if (paid.length > 0 && manifest.resources.buckets.mediaDesk === undefined)
    issues.push({
      path: ["resources", "buckets", "mediaDesk"],
      message: `missing: the desk's bucket, for the files of ${partList(paid)}`,
    });
  return issues;
}
const schemaFor = (world: string | undefined) =>
  manifestShape.superRefine((manifest, context) => {
    if (
      world !== undefined &&
      !reserved.includes(manifest.environment) &&
      !worldEnvironmentName.test(manifest.environment)
    )
      context.addIssue({
        code: "custom",
        message: `${manifest.environment} is no world environment name (${worldEnvironmentName})`,
      });
    // A gateway key without a judge is models off too (apps/runtime/src/cloudflare-entry.ts).
    if (
      world !== undefined &&
      (manifest.modelGateway === undefined || manifest.moderationJudge === undefined) &&
      manifest.personalDetails !== "opt-out"
    )
      context.addIssue({
        code: "custom",
        path: ["personalDetails"],
        message:
          'models are off for the personal-details check (no modelGateway or no moderationJudge): state "personalDetails": "opt-out"; without a judge, passwords and government ids are caught only by the exact checks',
      });
    if (reserved.includes(manifest.environment) !== (world === undefined))
      context.addIssue({
        code: "custom",
        message:
          world === undefined
            ? `${manifest.environment} is a world's environment; validate it with its world`
            : `${manifest.environment} is Clockgrove's environment, not a world's`,
      });
    if (
      manifest.mediaSearch &&
      manifest.mediaDesk?.uploads &&
      manifest.mediaDesk.uploads.transcribeModel !== "whisper-1"
    )
      context.addIssue({
        code: "custom",
        path: ["mediaDesk", "uploads", "transcribeModel"],
        message: "mediaSearch needs timed transcripts from whisper-1",
      });
    for (const issue of mediaDeskIssues(manifest)) context.addIssue({ code: "custom", ...issue });
    const { mcpSecrets, researchExecutor } = manifest.resources.database.roles;
    if (Boolean(mcpSecrets) !== Boolean(researchExecutor))
      context.addIssue({code: "custom", message: "Fixture staging requires the MCP provider and research executor together"});
    if (mcpSecrets && manifest.environment !== "staging")
      context.addIssue({code: "custom", message: "MCP provider login is restricted to fixture staging"});
    const prefix = resourcePrefix(world, manifest.environment);
    for (const suffix of derivedSuffixes)
      if (prefix.length + suffix.length > nameLimit)
        context.addIssue({
          code: "custom",
          message: `${prefix}${suffix} is longer than ${nameLimit} characters, Cloudflare's limit for Worker and R2 bucket names; choose a shorter environment name`,
        });
    if (manifest.authentication.providerEnvironment !== manifest.environment)
      context.addIssue({ code: "custom", message: "authentication environment mismatch" });
    // A test owner is optional for every world; the fixture world's staging, Clockgrove's validation
    // deployment, declares one (tests/infra/configuration.test.ts).
    const testOwner = manifest.authentication.testOwner;
    if (
      testOwner !== undefined &&
      !manifest.authentication.trustedIssuers.some(
        ({ kind, issuer }) => kind === "shared-key" && issuer === testOwner.issuer,
      )
    )
      context.addIssue({ code: "custom", message: "the test owner's issuer is no shared-key issuer" });
    // The runtime's own guest issuer for private games (docs/protocols/private-games/hosted.md).
    const guestIssuer = `https://${manifest.domains.runtime}/private-games`;
    if (manifest.authentication.trustedIssuers.some(({ issuer }) => issuer === guestIssuer))
      context.addIssue({
        code: "custom",
        message: `${guestIssuer} is the world's private-game guest issuer; no trusted issuer takes its name`,
      });
    // The desk's own Worker takes this name (scripts/ci/media-desk-deploy.mjs, mediaDeskWorker).
    const deskWorker = `${resourcePrefix(world, manifest.environment)}media-desk`;
    if (manifest.mediaDesk !== undefined && manifest.resources.worker === deskWorker)
      context.addIssue({
        code: "custom",
        path: ["resources", "worker"],
        message: `${deskWorker} is the media desk's own Worker: name the world's Worker otherwise`,
      });
    const names = Object.values(manifest.resources.queues).flatMap((queue) => [
      queue.name,
      queue.deadLetter,
    ]);
    if (new Set(names).size !== names.length)
      context.addIssue({ code: "custom", message: "queues must be distinct" });
    if (manifest.budgets.databaseMinCu > manifest.budgets.databaseMaxCu)
      context.addIssue({ code: "custom", message: "invalid database compute budget" });
    // Every resource name, all but the database's fixed role names and its region, carries the
    // pair's prefix; the AI Gateway id carries the pair's gateway prefix.
    const {
      database: { roles: _roles, region: _region, ...database },
      aiGateway,
      ...resources
    } = manifest.resources;
    const gateway = gatewayPrefix(world, manifest.environment);
    if (!aiGateway.startsWith(gateway))
      context.addIssue({
        code: "custom",
        path: ["resources", "aiGateway"],
        message: `the AI Gateway id must use canonical gateway prefix ${gateway}`,
      });
    const leaves = (value: unknown): unknown[] =>
      typeof value === "object" && value !== null ? Object.values(value).flatMap(leaves) : [value];
    for (const value of leaves({ ...resources, database }))
      if (typeof value !== "string" || !value.startsWith(prefix))
        context.addIssue({
          code: "custom",
          message: `resource must use canonical environment prefix ${prefix}`,
        });
  });
// Clockgrove's own no-account environments, `local` and `ci`.
export const environmentSchema = schemaFor(undefined);
// A world's environment; `world` is the world's slug (scripts/world/repository.mjs, worldSlug).
export const worldEnvironmentSchema = (world: string) => schemaFor(world);
export type EnvironmentManifest = z.infer<typeof manifestShape>;

export const secretSchema = z.strictObject({
  environment: environmentName,
  secrets: z
    .array(
      z.strictObject({
        name: z.enum([
          "CLOUDFLARE_API_TOKEN",
          "NEON_API_KEY",
          "INFRA_STATE_ACCESS_KEY_ID",
          "INFRA_STATE_SECRET_ACCESS_KEY",
          "DATABASE_URL",
          "MIGRATION_DATABASE_URL",
          "SUPPORT_DATABASE_URL",
          "BACKUP_DATABASE_URL",
          "RUNTIME_SIGNING_SECRET",
          "MANAGEMENT_DATABASE_URL",
          "WORLD_AUTHORIZATION_DATABASE_URL",
          "MODEL_PROVIDER_API_KEY",
          "TURNSTILE_SECRET_KEY",
          "CF_ACCESS_CLIENT_SECRET",
          "SENTRY_OTLP_TOKEN",
          "ARTIFACT_KEYRING",
          ...Object.values(modelGatewayCredentials),
          "MEDIA_SEARCH_KEY",
          ...Object.keys(mediaDeskSecrets),
        ]),
        consumer: z.enum([
          "opentofu/cloudflare",
          "opentofu/neon",
          "opentofu/state",
          "hyperdrive/runtime-role",
          "database/migrations",
          "database/support",
          "database/backup-verification",
          "runtime/signing",
          "runtime/management-readers",
          "runtime/world-authorization",
          "ai-gateway/provider",
          "runtime/turnstile",
          "operations/access",
          "observability/sentry",
          "runtime/artifact-encryption",
          "runtime/model-gateway",
          "runtime/media-search",
          "media-desk",
        ]),
      }),
    )
    .superRefine((secrets, context) => {
      if (new Set(secrets.map(({ name }) => name)).size !== secrets.length)
        context.addIssue({ code: "custom", message: "duplicate secret" });
    }),
});
export type SecretDeclaration = z.infer<typeof secretSchema>;
