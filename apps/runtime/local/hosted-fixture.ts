// A world in a hosted environment: scripts/ci/deploy.mjs provisions it from its world repository's
// pack and, when the environment declares one, links its test owner (`authentication.testOwner`)
// with the engine's own provisioning code, as ./world.ts does for a local world. The principal
// helpers live here, and the pack helpers in ./world-pack.ts, so the deploy loads no Miniflare.
import path from "node:path";
import { provisionWorld } from "@clockgrove/application";
import { decodeOpaqueId, decodePrivacyCeiling } from "@clockgrove/contracts";
import { PostgreSqlWorldProvisioningStore } from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { SignJWT } from "jose";
import { Client } from "pg";
import { HyperdrivePostgreSqlClient } from "../src/hyperdrive-postgres.js";
import {
  FIXTURE_PACK,
  guestDefinition,
  packWorld,
  serializeGuestDefinition,
  WorldRefusal,
} from "./world-pack.js";

/** The principal a hosted environment's test owner acts as. */
export const TEST_OWNER_PRINCIPAL = "principal-test-owner";

/**
 * The default owner grants include MCP installation, which world owners hold
 * by default (docs/protocols/mcp/installations.md).
 */
export const OWNER_GRANTS = [
  "runtime:world-observe",
  "runtime:world-inspect",
  "runtime:world-command",
  "runtime:world-clock",
  "runtime:world-operate",
  "runtime:world-repair",
  "runtime:world-purchase",
  "runtime:mcp-install",
];
export const OWNER_CEILING = ["public_scene", "operator_evidence", "conversation"];

export const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

/** The identity link and memberships of one principal, as SQL. */
export function principalRows(
  name: string,
  principalId: string,
  issuer: string,
  subject: string,
  scope: { readonly tenantId: string; readonly worldId: string; readonly timelineId: string },
  spaces: readonly string[],
  grants: readonly string[],
  ceiling: readonly string[],
  roles: readonly string[] = ["world-member"],
): string {
  const privacy = JSON.stringify({ version: 1, allowedCategories: ceiling });
  return [
    `INSERT INTO clockgrove_management.principals VALUES (${literal(principalId)}, NULL) ON CONFLICT DO NOTHING;`,
    // A new pack version has another tenant, but the same installation identities.
    `INSERT INTO clockgrove_management.identity_links
      SELECT ${literal(issuer)}, ${literal(subject)}, ${literal(`identity-${name}`)}, ${literal(principalId)}, NULL
      WHERE NOT EXISTS (SELECT FROM clockgrove_management.identity_links
        WHERE issuer=${literal(issuer)} AND subject=${literal(subject)}
          AND external_identity_id=${literal(`identity-${name}`)} AND principal_id=${literal(principalId)} AND revoked_at IS NULL);`,
    `INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES (${literal(scope.tenantId)}, ${literal(principalId)}) ON CONFLICT DO NOTHING;`,
    ...spaces.map(
      (spaceId, index) =>
        `INSERT INTO clockgrove.world_memberships (tenant_id, world_id, timeline_id, space_id, principal_id, membership_id, persona_id, roles, grants, privacy_ceiling, committed_at) VALUES (${[scope.tenantId, scope.worldId, scope.timelineId, spaceId, principalId, `membership-${name}-${index}`, `persona-${name}`].map(literal).join(", ")}, ARRAY[${roles.map(literal).join(",")}], ARRAY[${grants.map(literal).join(",")}], ${literal(privacy)}, now());`,
    ),
  ].join("\n");
}

/** Local disposable credentials only; hosted provisioning never calls this helper. */
export function localWorldPrincipalRows(
  issuer: string,
  scope: { readonly tenantId: string; readonly worldId: string; readonly timelineId: string },
  spaces: readonly string[],
  showcase: boolean,
): string {
  const rows = [
    principalRows(
      "owner",
      "principal-runtime",
      issuer,
      "local-owner",
      scope,
      spaces,
      showcase ? [...OWNER_GRANTS, "runtime:world-ingest"] : OWNER_GRANTS,
      OWNER_CEILING,
      ["world-member", "owner"],
    ),
    principalRows(
      "player",
      "principal-player",
      issuer,
      "local-player",
      scope,
      spaces,
      ["runtime:world-observe", "runtime:world-command"],
      ["public_scene", "conversation"],
    ),
  ];
  if (showcase) {
    const firstSpace = spaces[0];
    if (firstSpace === undefined) throw new WorldRefusal("the showcase declares no space");
    rows.push(
      principalRows(
        "product-author",
        "principal-product-author",
        issuer,
        "local-product-author",
        scope,
        [firstSpace],
        ["runtime:world-author"],
        ["public_scene", "private_cognition"],
      ),
      principalRows(
        "product-guide",
        "principal-product-guide",
        issuer,
        "local-product-guide",
        scope,
        [firstSpace],
        ["runtime:actor-govern", "runtime:world-inspect"],
        ["private_cognition"],
      ),
      principalRows(
        "product-investigator",
        "principal-product-investigator",
        issuer,
        "local-product-investigator",
        scope,
        [firstSpace],
        ["runtime:world-author", "runtime:world-inspect"],
        ["private_cognition", "operator_evidence"],
      ),
    );
  }
  return rows.join("\n");
}

/**
 * Provisions the world `pack` seeds through `connectionString` (a role that bypasses row security,
 * the deploy's migrator) and, when `testOwner` is given, links it to TEST_OWNER_PRINCIPAL as the
 * world's owner. A database whose world has a routed epoch and, with a test owner, the owner's link
 * and a membership in each of its spaces needs only the staging fixture author check. We read its
 * own rows, so a link an earlier pack version's world left does not pass it. A run stopped part way
 * is finished by the next: provisioning resumes its case, an existing link is kept, and the
 * memberships and epoch commit together. A link or membership an operator revoked stays revoked.
 * `bounds`, when given, limits connecting and each query of both its clients to `timeoutMs`, so a
 * database that stops answering fails provisioning instead of holding it.
 */
export async function provisionHostedWorld(
  pack: string,
  connectionString: string,
  testOwner?: { readonly issuer: string; readonly subject: string },
  environment?: string,
  bounds?: { readonly timeoutMs: number },
): Promise<"provisioned" | "present"> {
  const { source, artifact, birth, firstSpace } = await packWorld(pack);
  const scope = birth.world;
  const spaces = birth.spaces.map((space) => space.spaceId);
  const client = new Client({
    connectionString,
    ...(bounds && {
      connectionTimeoutMillis: bounds.timeoutMs,
      query_timeout: bounds.timeoutMs,
      statement_timeout: bounds.timeoutMs,
    }),
  });
  // Connection errors surface through the awaited calls; an unhandled one would crash the deploy.
  client.on("error", () => {});
  await client.connect();
  try {
    // An environment that no longer declares a test owner leaves none behind: the deploy refuses
    // while the test owner principal still holds a membership in this world or in any world an
    // earlier version of this pack provisioned here (a world's ids derive from the pack version, so
    // a version bump alone would otherwise hide the earlier world's memberships).
    if (testOwner === undefined) {
      const lingering = await client.query(
        `SELECT 1 FROM clockgrove.world_memberships m
          WHERE m.principal_id = $3
            AND ((m.tenant_id = $1 AND m.world_id = $2)
              OR EXISTS (SELECT 1 FROM clockgrove_birth.provisioning_cases c
                          WHERE c.tenant_id = m.tenant_id AND c.case_id = 'case-' || m.world_id
                            AND c.pack_id = $4))
          LIMIT 1`,
        [scope.tenantId, scope.worldId, TEST_OWNER_PRINCIPAL, artifact.packId],
      );
      if (lingering.rows.length > 0)
        throw new WorldRefusal(
          "the environment declares no test owner, but the test owner principal still holds memberships in this world or an earlier version of its pack; remove them or declare the test owner",
        );
    }
    const existing = await client.query(
      `SELECT EXISTS (SELECT 1 FROM clockgrove.worlds WHERE tenant_id = $1 AND world_id = $2)
          -- The world was born from this very artifact: the same id and version with other
          -- content goes on to provisioning, whose request hash refuses it.
          AND EXISTS (SELECT 1 FROM clockgrove_birth.provisioning_cases
                       WHERE tenant_id = $1 AND case_id = $8 AND status = 'ready'
                         AND pack_id = $9 AND pack_version = $10 AND content_hash = $11)
          AND ($3::text IS NULL OR (
            EXISTS (SELECT 1 FROM clockgrove_management.identity_links
                     WHERE issuer = $3 AND subject = $4 AND principal_id = $5)
            AND (SELECT count(DISTINCT space_id) FROM clockgrove.world_memberships
                  WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $6 AND principal_id = $5
                    AND space_id = ANY($7::text[])) = cardinality($7::text[])))
          AND EXISTS (SELECT 1 FROM clockgrove.timeline_partitions WHERE tenant_id = $1 AND world_id = $2)
          AND NOT EXISTS (SELECT 1 FROM clockgrove.timeline_partitions
                           WHERE tenant_id = $1 AND world_id = $2 AND routing_epoch = 0) AS present`,
      [
        scope.tenantId,
        scope.worldId,
        testOwner?.issuer ?? null,
        testOwner?.subject ?? null,
        TEST_OWNER_PRINCIPAL,
        scope.timelineId,
        spaces,
        `case-${scope.worldId}`,
        artifact.packId,
        artifact.version,
        artifact.contentHash,
      ],
    );
    // A previous deploy may already have created the owner before authoring was enabled.
    const reconcileAuthor = async () => {
      if (!testOwner || environment !== "staging" || pack !== path.dirname(FIXTURE_PACK))
        return false;
      const { rowCount } = await client.query(
        `UPDATE clockgrove.world_memberships AS m
            SET grants = CASE WHEN 'runtime:world-author' = ANY(grants) THEN grants
                              ELSE array_append(grants, 'runtime:world-author') END,
                privacy_ceiling = CASE WHEN privacy_ceiling->'allowedCategories' ? 'private_cognition'
                                       THEN privacy_ceiling
                                       ELSE jsonb_insert(privacy_ceiling, '{allowedCategories,-1}', '"private_cognition"', true) END
          WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3 AND space_id = $4
            AND principal_id = $5 AND clockgrove.membership_in_force(m)
            AND (NOT ('runtime:world-author' = ANY(grants))
              OR NOT (privacy_ceiling->'allowedCategories' ? 'private_cognition'))`,
        [scope.tenantId, scope.worldId, scope.timelineId, firstSpace, TEST_OWNER_PRINCIPAL],
      );
      return rowCount === 1;
    };
    if (existing.rows[0]?.present === true)
      return (await reconcileAuthor()) ? "provisioned" : "present";
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [scope.tenantId, String(source.manifest.id)],
    );
    await client.query(
      `INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES ($1, 'principal-runtime') ON CONFLICT DO NOTHING`,
      [scope.tenantId],
    );
    await client.query("COMMIT");
    const authorization = {
      tenantId: decodeOpaqueId(scope.tenantId, "TenantId"),
      principalId: decodeOpaqueId("principal-runtime", "PrincipalId"),
      privacyCeiling: decodePrivacyCeiling({ version: 1, allowedCategories: ["public_scene"] }),
    };
    const provisioning = new HyperdrivePostgreSqlClient(connectionString, bounds);
    try {
      await provisionWorld(
        { authorization, caseId: `case-${scope.worldId}`, artifact, source },
        {
          store: new PostgreSqlWorldProvisioningStore(provisioning),
          genesis: { seed: async () => ({ ok: true, birth }) },
          decodeResource,
        },
      );
    } finally {
      await provisioning.close();
    }
    await client.query("BEGIN");
    // Only a fresh partition's epoch: a redeploy never moves a live world's routing back.
    await client.query(
      `UPDATE clockgrove.timeline_partitions SET routing_epoch = 1
        WHERE tenant_id = $1 AND world_id = $2 AND routing_epoch = 0`,
      [scope.tenantId, scope.worldId],
    );
    if (testOwner) await linkHostedTestOwner(client, testOwner, scope, spaces);
    await reconcileAuthor();
    await client.query("COMMIT");
    return "provisioned";
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * Sets how many private worlds one person may keep in the world `pack` seeds, from its environment's
 * `privateWorlds`. A hosted world whose owner has no sign-in has nobody to send `rule`, and without
 * one no player can start a world. Run at every deploy, so a recreated database has it too.
 */
export async function setHostedWorldStarts(
  pack: string,
  connectionString: string,
  rule: {
    readonly worldsPerPerson: number;
    readonly guestIdleDays?: number;
    readonly personIdleDays?: number;
    readonly guestLimit?: number;
  },
): Promise<void> {
  const { birth } = await packWorld(pack);
  const client = new Client({ connectionString });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query(
      `WITH rule AS (
         INSERT INTO clockgrove_birth.world_start_rules (tenant_id, worlds_per_person, guest_idle_days, person_idle_days)
         VALUES ($1, $2, coalesce($3::integer, 14), coalesce($4::integer, 365))
         ON CONFLICT (tenant_id) DO UPDATE SET worlds_per_person = excluded.worlds_per_person,
           guest_idle_days = excluded.guest_idle_days, person_idle_days = excluded.person_idle_days
         RETURNING tenant_id)
       INSERT INTO clockgrove_birth.guest_limits (tenant_id, guest_limit)
       SELECT tenant_id, coalesce($5::integer, 1024) FROM rule
       ON CONFLICT (tenant_id) DO UPDATE SET guest_limit = excluded.guest_limit`,
      [
        birth.world.tenantId,
        rule.worldsPerPerson,
        rule.guestIdleDays ?? null,
        rule.personIdleDays ?? null,
        rule.guestLimit ?? null,
      ],
    );
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * Switches on players' own words in the world `pack` seeds, with the allowance its environment's
 * `playerWords` names. A hosted world whose owner has no sign-in has nobody to switch them on. Run
 * at every deploy, so a recreated database has it too. What was already spent stays spent.
 */
export async function setHostedPlayerWords(
  pack: string,
  connectionString: string,
  words: { readonly allowanceMicrousd: number },
): Promise<void> {
  const { birth } = await packWorld(pack);
  const client = new Client({ connectionString });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query(
      `INSERT INTO clockgrove.referee_budgets (tenant_id, world_id, enabled, limit_microusd)
       VALUES ($1, $2, true, $3)
       ON CONFLICT (tenant_id, world_id) DO UPDATE
         SET enabled = true, limit_microusd = excluded.limit_microusd`,
      [birth.world.tenantId, birth.world.worldId, words.allowanceMicrousd],
    );
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * The test owner's principal, identity link and memberships in this world, each kept when it is
 * already there (an earlier pack version's world leaves the principal and link). A link of the
 * same issuer and subject to another principal is refused, not taken over.
 */
async function linkHostedTestOwner(
  client: Client,
  testOwner: { readonly issuer: string; readonly subject: string },
  scope: { readonly tenantId: string; readonly worldId: string; readonly timelineId: string },
  spaces: readonly string[],
): Promise<void> {
  const owner = TEST_OWNER_PRINCIPAL;
  await client.query(
    `INSERT INTO clockgrove_management.principals VALUES ($1, NULL) ON CONFLICT DO NOTHING`,
    [owner],
  );
  await client.query(
    `INSERT INTO clockgrove_management.identity_links VALUES ($1, $2, $3, $4, NULL) ON CONFLICT DO NOTHING`,
    [testOwner.issuer, testOwner.subject, "identity-test-owner", owner],
  );
  const link = await client.query(
    `SELECT principal_id FROM clockgrove_management.identity_links WHERE issuer = $1 AND subject = $2`,
    [testOwner.issuer, testOwner.subject],
  );
  if (link.rows[0]?.principal_id !== owner)
    throw new WorldRefusal(
      "the test owner's identity is not linked to the test owner principal: another link holds its issuer and subject or its identity id",
    );
  await client.query(
    `INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [scope.tenantId, owner],
  );
  const privacy = JSON.stringify({ version: 1, allowedCategories: OWNER_CEILING });
  for (const [index, spaceId] of spaces.entries())
    await client.query(
      `INSERT INTO clockgrove.world_memberships (tenant_id, world_id, timeline_id, space_id, principal_id, membership_id, persona_id, roles, grants, privacy_ceiling, committed_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'persona-test-owner', ARRAY['world-member'], $7::text[], $8::jsonb, now())
       ON CONFLICT DO NOTHING`,
      [
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        spaceId,
        owner,
        `membership-test-owner-${index}`,
        OWNER_GRANTS,
        privacy,
      ],
    );
}

/**
 * A token of the environment's shared-key test issuer for its test owner (HS256, as a game backend
 * mints one), lasting `expiresIn` seconds. `keys` is the `TRUSTED_ISSUER_KEYS` secret.
 */
/**
 * The serialized guest definition a hosted world publishes for the pack at `pack`, and its
 * sha256 hex; undefined when the pack declares no visitor policy.
 */
export async function hostedGuestDefinition(pack: string): Promise<
  | {
      readonly bytes: Uint8Array;
      readonly digest: string;
      readonly sharedGuests: boolean;
      readonly privateGuests: boolean;
    }
  | undefined
> {
  const { source, birth } = await packWorld(pack);
  const published = await guestDefinition(source, birth);
  if (!published) return undefined;
  return {
    bytes: serializeGuestDefinition(published.definition),
    digest: published.digest,
    // The definition's policy is the pack's parsed visitor policy, opt-in included.
    privateGuests:
      (published.definition.policy as { readonly privateGuests?: boolean }).privateGuests === true,
    sharedGuests:
      (published.definition.policy as { readonly sharedGuests?: boolean }).sharedGuests === true,
  };
}

export async function mintTestOwnerToken(
  issuer: { readonly issuer: string; readonly audience: string },
  subject: string,
  keys: string,
  expiresIn: number,
): Promise<{ readonly token: string; readonly expiresAt: number }> {
  const key = (JSON.parse(keys) as Record<string, string | undefined>)[issuer.issuer];
  if (key === undefined) throw new Error(`TRUSTED_ISSUER_KEYS has no key for ${issuer.issuer}`);
  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresAt = issuedAt + expiresIn;
  const token = await new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(issuer.issuer)
    .setAudience(issuer.audience)
    .setSubject(subject)
    .setIssuedAt(issuedAt)
    .setExpirationTime(expiresAt)
    .sign(Buffer.from(key, "base64url"));
  return { token, expiresAt };
}
