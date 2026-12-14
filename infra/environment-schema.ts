import { z } from "zod";
import { assertNoSecretValues } from "../scripts/check-secrets.mjs";

export const environments = ["local", "ci", "development", "staging"] as const;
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
const name = safe.pipe(z.string().regex(/^[a-z][a-z0-9-]{1,62}$/));
const domain = safe.pipe(z.string().regex(/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/));
const queue = z.strictObject({ name, deadLetter: name });
export const environmentSchema = z
  .strictObject({
    environment: environmentName,
    resources: z.strictObject({
      worker: name,
      queues: z.strictObject({
        worldReactions: queue,
        cognitiveIndexing: queue,
        externalEffects: queue,
      }),
      buckets: z.strictObject({ artifacts: name, assets: name, backups: name }),
      hyperdrive: name,
      // Workers Analytics Engine dataset; Wrangler binds it and the first write creates it.
      analytics: name,
      aiGateway: name,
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
            .strictObject({ role: safe.optional(), ageVerified: safe.optional(), region: safe.optional() })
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
    // The Cloudflare plan of the zone serving `domains`: it decides which rate-limiting rule the
    // zone can hold. `paid` is Pro or higher.
    cloudflareZonePlan: z.enum(["free", "paid"]),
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
    compatibilityDate: z.iso.date(),
    modelAliases: z.strictObject({
      default: z.enum(["fixture", "interactive-standard"]),
      background: z.enum(["fixture", "background-standard"]),
    }),
  })
  .superRefine((manifest, context) => {
    if (manifest.authentication.providerEnvironment !== manifest.environment)
      context.addIssue({ code: "custom", message: "authentication environment mismatch" });
    const testOwner = manifest.authentication.testOwner;
    if (manifest.environment === "staging" && testOwner === undefined)
      context.addIssue({
        code: "custom",
        message: "staging declares a test owner of a shared-key test issuer",
      });
    if (
      testOwner !== undefined &&
      !manifest.authentication.trustedIssuers.some(
        ({ kind, issuer }) => kind === "shared-key" && issuer === testOwner.issuer,
      )
    )
      context.addIssue({ code: "custom", message: "the test owner's issuer is no shared-key issuer" });
    const names = Object.values(manifest.resources.queues).flatMap((queue) => [
      queue.name,
      queue.deadLetter,
    ]);
    if (new Set(names).size !== names.length)
      context.addIssue({ code: "custom", message: "queues must be distinct" });
    if (manifest.budgets.databaseMinCu > manifest.budgets.databaseMaxCu)
      context.addIssue({ code: "custom", message: "invalid database compute budget" });
    const checkNames = (value: unknown): void => {
      if (
        typeof value === "string" &&
        !value.startsWith(`clockgrove-${manifest.environment}-`) &&
        value !== "aws-us-west-2" &&
        !value.startsWith("clockgrove_")
      )
        context.addIssue({
          code: "custom",
          message: "resource must use canonical environment prefix",
        });
      else if (typeof value === "object" && value !== null)
        Object.values(value).forEach(checkNames);
    };
    checkNames(manifest.resources);
  });
export type EnvironmentManifest = z.infer<typeof environmentSchema>;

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
        ]),
      }),
    )
    .superRefine((secrets, context) => {
      if (new Set(secrets.map(({ name }) => name)).size !== secrets.length)
        context.addIssue({ code: "custom", message: "duplicate secret" });
    }),
});
export type SecretDeclaration = z.infer<typeof secretSchema>;
