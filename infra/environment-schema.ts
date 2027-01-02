import { z } from "zod";
import { assertNoSecretValues } from "../scripts/check-secrets.mjs";
import {
  gatewayPrefix,
  resourcePrefix as worldResourcePrefix,
  environmentName as worldEnvironmentName,
} from "../scripts/world/repository.mjs";
import { deployedFactory } from "./media-factory.ts";
import { mcpAppsSetting } from "./mcp-apps-schema.ts";

// `local` and `ci` are Clockgrove's no-account modes; any other name belongs to a world repository.
const environmentName = z.union([
  z.enum(["local", "ci"]),
  z.string().regex(/^[a-z][a-z0-9-]{0,30}$/),
]);
const requestsPerMinute = z.number().int().min(1).max(10000);
// As the `rule` route accepts them (apps/runtime/src/private-worlds.ts, `count`).
const ruleCount = z.number().int().min(1).max(100_000);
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
const derivedSuffixes = ["rate-limit", "waf"];
const domain = safe.pipe(z.string().regex(/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/));
const queue = z.strictObject({ name, deadLetter: name });
const bringCount = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional();
const bringLimits = z.strictObject({ perVisitor: bringCount, worldTotal: bringCount });
const microusd = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const microusdRate = z.number().nonnegative().max(Number.MAX_SAFE_INTEGER);
const checkModel = safe.refine((value) => value.trim() !== "", { message: "names no model" });
export const playerMediaSecrets = ["PLAYER_MEDIA_OWNER", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "ANTHROPIC_API_KEY"] as const;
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
      requestsPerMinute,
      addressRequestsPerMinute: requestsPerMinute.optional(),
      relay: z.strictObject({ issuer: safe, subject: safe, requestsPerMinute }).optional(),
      databaseMinCu: z.number().min(0.25).max(16),
      databaseMaxCu: z.number().min(0.25).max(16),
    }),
    // When true a deploy recreates a database that holds another clockgrove schema:
    // for worlds whose data players do not keep (docs/runbooks/database.md).
    disposableData: z.boolean().optional(),
    // Who may start private worlds here (docs/protocols/private-worlds.md): set at each deploy, for a
    // world whose owner has no sign-in to send `rule` with. Absent leaves the owner's own rule.
    privateWorlds: z
      .strictObject({
        worldsPerPerson: ruleCount,
        guestIdleDays: ruleCount.max(36_500).optional(),
        personIdleDays: ruleCount.max(36_500).optional(),
        guestLimit: ruleCount.optional(),
      })
      .optional(),
    // What the world may spend in all on models that fit players' own words to an act
    // (docs/protocols/visitor-anchors.md#referee-budget): set at each deploy, for a world whose owner
    // has no sign-in to switch them on with. Absent leaves the owner's own setting.
    playerWords: z.strictObject({ allowanceMicrousd: microusd }).optional(),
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
    allowSwearing: z.boolean().default(false),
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
    // Prices are the operator's verified USD per million tokens.
    crisisJudge: z
      .strictObject({
        modelAlias: safe.trim().min(1),
        model: safe.trim().min(1),
        priceUsdPerMTok: z.strictObject({
          input: z.number().nonnegative(),
          output: z.number().nonnegative(),
        }),
        maxOutputTokens: z.int().min(1).max(1_000_000),
        policyVersion: safe.trim().min(1).optional(),
        confidenceThreshold: z.int().min(0).max(10000).optional(),
        maxCostMicrousd: z.int().positive().optional(),
        deadlineMs: z.int().min(1).max(5000).optional(),
      })
      .optional(),
    // The dedicated GroveIndex origin. Identity comes from the provisioned pack.
    mediaSearch: safe
      .refine(
        (value) => value.startsWith("https://") && URL.canParse(value) && new URL(value).origin === value,
        "expected an exact https origin",
      )
      .optional(),
    mediaFactory: deployedFactory.optional(),
    playerMedia: playerMedia.optional(),
  });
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
    if (manifest.playerWords && manifest.modelGateway === undefined)
      context.addIssue({
        code: "custom",
        path: ["playerWords"],
        message: "players' own words need a model: name a modelGateway",
      });
    if (reserved.includes(manifest.environment) !== (world === undefined))
      context.addIssue({
        code: "custom",
        message:
          world === undefined
            ? `${manifest.environment} is a world's environment; validate it with its world`
            : `${manifest.environment} is Clockgrove's environment, not a world's`,
      });
    if (manifest.playerMedia && !!manifest.mediaFactory?.paid === !!manifest.playerMedia.allowanceMicrousd)
      context.addIssue({
        code: "custom",
        path: ["playerMedia", "allowanceMicrousd"],
        message: manifest.mediaFactory?.paid ? "omit when sharing mediaFactory.paid.allowanceMicrousd" : "supply a world allowance in µUSD",
      });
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
    // The runtime's own guest issuer for guest play.
    const guestIssuer = `https://${manifest.domains.runtime}/private-games`;
    if (manifest.authentication.trustedIssuers.some(({ issuer }) => issuer === guestIssuer))
      context.addIssue({
        code: "custom",
        message: `${guestIssuer} is the world's guest issuer; no trusted issuer takes its name`,
      });
    const names = Object.values(manifest.resources.queues).flatMap((queue) => [
      queue.name,
      queue.deadLetter,
    ]);
    if (new Set(names).size !== names.length)
      context.addIssue({ code: "custom", message: "queues must be distinct" });
    const { relay } = manifest.budgets;
    if (relay) {
      if (!manifest.authentication.trustedIssuers.some(({ issuer }) => issuer === relay.issuer))
        context.addIssue({ code: "custom", message: "the relay must name a trusted issuer" });
      if (relay.requestsPerMinute <= manifest.budgets.requestsPerMinute)
        context.addIssue({ code: "custom", message: "the relay needs a higher request budget" });
    }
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
          "MODEL_PROVIDER_API_KEY",
          "TURNSTILE_SECRET_KEY",
          "CF_ACCESS_CLIENT_SECRET",
          "SENTRY_OTLP_TOKEN",
          "ARTIFACT_KEYRING",
          ...Object.values(modelGatewayCredentials),
          "MEDIA_SEARCH_KEY",
          ...playerMediaSecrets,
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
          "ai-gateway/provider",
          "runtime/turnstile",
          "operations/access",
          "observability/sentry",
          "runtime/artifact-encryption",
          "runtime/model-gateway",
          "runtime/media-search",
          "runtime/player-media",
        ]),
      }),
    )
    .superRefine((secrets, context) => {
      if (new Set(secrets.map(({ name }) => name)).size !== secrets.length)
        context.addIssue({ code: "custom", message: "duplicate secret" });
    }),
});
export type SecretDeclaration = z.infer<typeof secretSchema>;
