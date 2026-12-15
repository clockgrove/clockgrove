// A world in a hosted environment: scripts/ci/deploy.mjs provisions it from its world repository's
// pack and, when the environment declares one, links its test owner (`authentication.testOwner`)
// with the engine's own provisioning code, as ./world.ts does for a local world. The pack and
// principal helpers live here so the deploy loads no Miniflare.
import { realpath } from "node:fs/promises";
import path from "node:path";
import { provisionWorld } from "@clockgrove/application";
import { decodeOpaqueId, decodePrivacyCeiling } from "@clockgrove/contracts";
import { initializeNamedRandomStreams, sha256Hex } from "@clockgrove/kernel";
import { PostgreSqlWorldProvisioningStore } from "@clockgrove/persistence";
import { createSimulatorPackPorts, previewSeedProjection } from "@clockgrove/simulator";
import { buildWorldPack, decodeResource } from "@clockgrove/world-pack-sdk";
import { SignJWT } from "jose";
import { Client } from "pg";
import { readPackDirectory, sdkSource } from "../../../packages/simulator/cli/pack-source.js";
import { HyperdrivePostgreSqlClient } from "../src/hyperdrive-postgres.js";
import { seedProvisioningBirth } from "../src/workflows.js";
import { rewriteFixture, showcaseVariant } from "./showcase.js";

/** The fixture world's pack. */
export const FIXTURE_PACK = path.resolve(import.meta.dirname, "../../../worlds/fixture/reference");
/** The principal a hosted environment's test owner acts as. */
export const TEST_OWNER_PRINCIPAL = "principal-test-owner";

/**
 * A refusal this module raises itself; its message names the cause and holds no secret, so the
 * deploy prints it.
 */
export class WorldRefusal extends Error {
  override readonly name = "WorldRefusal";
}

const hashPorts = { sha256: async (bytes: Uint8Array) => sha256Hex(bytes) };

/**
 * The default owner grants include MCP installation, which world owners hold
 * by default (docs/protocols/mcp.md).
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

interface PackSource {
  readonly manifest: Record<string, unknown>;
  readonly resources: Readonly<Record<string, Uint8Array>>;
  readonly dependencyArtifacts: readonly unknown[];
}

interface RandomStreamDeclaration {
  readonly name: string;
  readonly seed: string;
  readonly state: readonly number[];
  readonly draws: number;
}

export async function isReferenceShowcase(pack: string, scenario?: string): Promise<boolean> {
  return scenario === "showcase" && (await realpath(pack)) === (await realpath(FIXTURE_PACK));
}

/**
 * The pack's source, with every declared random stream reseeded from `seed` (the kernel's
 * installation seeding) and the seed projection hash that seeding gives, when a seed is given.
 */
export async function localWorldSource(
  pack: string,
  seed?: string,
  scenario?: string,
): Promise<PackSource> {
  const original = sdkSource(await readPackDirectory(pack));
  const source: PackSource = (await isReferenceShowcase(pack, scenario))
    ? rewriteFixture(original, showcaseVariant)
    : (original as PackSource);
  if (seed === undefined) return source;
  if (seed.length === 0) throw new WorldRefusal("--seed must not be empty");
  const streams = (source.manifest.randomStreams ?? []) as readonly RandomStreamDeclaration[];
  const seeded = initializeNamedRandomStreams(
    { version: 1, seed },
    streams.map((stream) => stream.name),
  );
  const manifest = {
    ...source.manifest,
    randomStreams: streams.map((stream) => ({
      ...stream,
      seed,
      state: (seeded[stream.name]?.state ?? []).map(Number),
      draws: 0,
    })),
  };
  const preview = await previewSeedProjection({ ...source, manifest }, hashPorts);
  if (!preview.ok) throw new WorldRefusal(`the pack cannot be seeded: ${preview.error.code}`);
  return { ...source, manifest: { ...manifest, expectedSeedProjectionHash: preview.value.actual } };
}

/** The world a pack source seeds: its built artifact and genesis birth. */
export async function localWorldBirth(source: PackSource) {
  const built = await buildWorldPack(source, createSimulatorPackPorts(hashPorts));
  if (!built.ok) throw new WorldRefusal(`the pack does not build: ${built.error.code}`);
  const { artifact } = built.value;
  const seeded = await seedProvisioningBirth(artifact, source);
  if (!seeded.ok) throw new WorldRefusal(`the pack cannot be seeded: ${seeded.refusal.code}`);
  return { artifact, birth: seeded.birth };
}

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
): string {
  const privacy = JSON.stringify({ version: 1, allowedCategories: ceiling });
  return [
    `INSERT INTO clockgrove_management.principals VALUES (${literal(principalId)}, NULL) ON CONFLICT DO NOTHING;`,
    `INSERT INTO clockgrove_management.identity_links VALUES (${literal(issuer)}, ${literal(subject)}, ${literal(`identity-${name}`)}, ${literal(principalId)}, NULL);`,
    `INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES (${literal(scope.tenantId)}, ${literal(principalId)}) ON CONFLICT DO NOTHING;`,
    ...spaces.map(
      (spaceId, index) =>
        `INSERT INTO clockgrove.world_memberships (tenant_id, world_id, timeline_id, space_id, principal_id, membership_id, persona_id, roles, grants, privacy_ceiling, committed_at) VALUES (${[scope.tenantId, scope.worldId, scope.timelineId, spaceId, principalId, `membership-${name}-${index}`, `persona-${name}`].map(literal).join(", ")}, ARRAY['world-member'], ARRAY[${grants.map(literal).join(",")}], ${literal(privacy)}, now());`,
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

async function packWorld(pack: string) {
  const source = await localWorldSource(pack);
  const { artifact, birth } = await localWorldBirth(source);
  const firstSpace = birth.spaces[0]?.spaceId;
  if (firstSpace === undefined) throw new WorldRefusal("the pack declares no space");
  return { source, artifact, birth, firstSpace };
}

/** The scope of the world `pack` seeds, at its first space. */
export async function worldScope(pack: string): Promise<{
  readonly tenantId: string;
  readonly worldId: string;
  readonly timelineId: string;
  readonly spaceId: string;
}> {
  const { birth, firstSpace } = await packWorld(pack);
  const { tenantId, worldId, timelineId } = birth.world;
  return { tenantId, worldId, timelineId, spaceId: firstSpace };
}

export const fixtureWorldScope = () => worldScope(FIXTURE_PACK);

/**
 * Provisions the world `pack` seeds through `connectionString` (a role that bypasses row security,
 * the deploy's migrator) and, when `testOwner` is given, links it to TEST_OWNER_PRINCIPAL as the
 * world's owner. A database whose world has a routed epoch and, with a test owner, the owner's link
 * and a membership in each of its spaces needs only the staging fixture author check. We read its
 * own rows, so a link an earlier pack version's world left does not pass it. A run stopped part way
 * is finished by the next: provisioning resumes its case, an existing link is kept, and the
 * memberships and epoch commit together. A link or membership an operator revoked stays revoked.
 */
export async function provisionHostedWorld(
  pack: string,
  connectionString: string,
  testOwner?: { readonly issuer: string; readonly subject: string },
  environment?: string,
): Promise<"provisioned" | "present"> {
  const { source, artifact, birth, firstSpace } = await packWorld(pack);
  const scope = birth.world;
  const spaces = birth.spaces.map((space) => space.spaceId);
  const client = new Client({ connectionString });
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
    const provisioning = new HyperdrivePostgreSqlClient(connectionString);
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
