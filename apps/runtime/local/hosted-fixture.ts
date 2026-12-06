// The fixture world (worlds/fixture/reference, `pnpm dev:world`'s default pack) in a hosted
// environment: scripts/ci/deploy.mjs provisions it and links the environment's test owner
// (`authentication.testOwner`) with the engine's own provisioning code, as ./world.ts does for a
// local world. The pack and principal helpers live here so the deploy loads no Miniflare.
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

/** The fixture world's pack. */
export const FIXTURE_PACK = path.resolve(import.meta.dirname, "../../../worlds/fixture/reference");
/** The principal a hosted environment's test owner acts as. */
export const FIXTURE_TEST_OWNER_PRINCIPAL = "principal-fixture-test-owner";

const hashPorts = { sha256: async (bytes: Uint8Array) => sha256Hex(bytes) };

/**
 * The owner holds every grant but authoring (forks), with MCP installation, which world owners hold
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

/**
 * The pack's source, with every declared random stream reseeded from `seed` (the kernel's
 * installation seeding) and the seed projection hash that seeding gives, when a seed is given.
 */
export async function localWorldSource(pack: string, seed?: string): Promise<PackSource> {
  const source = sdkSource(await readPackDirectory(pack)) as PackSource;
  if (seed === undefined) return source;
  if (seed.length === 0) throw new Error("--seed must not be empty");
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
  if (!preview.ok) throw new Error(`the pack cannot be seeded: ${preview.error.code}`);
  return { ...source, manifest: { ...manifest, expectedSeedProjectionHash: preview.value.actual } };
}

/** The world a pack source seeds: its built artifact and genesis birth. */
export async function localWorldBirth(source: PackSource) {
  const built = await buildWorldPack(source, createSimulatorPackPorts(hashPorts));
  if (!built.ok) throw new Error(`the pack does not build: ${built.error.code}`);
  const { artifact } = built.value;
  const seeded = await seedProvisioningBirth(artifact, source);
  if (!seeded.ok) throw new Error(`the pack cannot be seeded: ${seeded.refusal.code}`);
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

async function fixtureWorld() {
  const source = await localWorldSource(FIXTURE_PACK);
  const { artifact, birth } = await localWorldBirth(source);
  const firstSpace = birth.spaces[0]?.spaceId;
  if (firstSpace === undefined) throw new Error("the fixture pack declares no space");
  return { source, artifact, birth, firstSpace };
}

/** The fixture world's scope, at the pack's first space. */
export async function fixtureWorldScope(): Promise<{
  readonly tenantId: string;
  readonly worldId: string;
  readonly timelineId: string;
  readonly spaceId: string;
}> {
  const { birth, firstSpace } = await fixtureWorld();
  const { tenantId, worldId, timelineId } = birth.world;
  return { tenantId, worldId, timelineId, spaceId: firstSpace };
}

/**
 * Provisions the fixture world through `connectionString` (a role that bypasses row security, the
 * deploy's migrator) and links `testOwner` to FIXTURE_TEST_OWNER_PRINCIPAL as the world's owner.
 * A database already holding the world and that link is left as it is ("present"). A run stopped
 * part way is finished by the next: provisioning resumes its case, and the link and memberships
 * commit together.
 */
export async function provisionHostedFixtureWorld(
  connectionString: string,
  testOwner: { readonly issuer: string; readonly subject: string },
): Promise<"provisioned" | "present"> {
  const { source, artifact, birth } = await fixtureWorld();
  const scope = birth.world;
  const spaces = birth.spaces.map((space) => space.spaceId);
  const client = new Client({ connectionString });
  // Connection errors surface through the awaited calls; an unhandled one would crash the deploy.
  client.on("error", () => {});
  await client.connect();
  try {
    const existing = await client.query(
      `SELECT EXISTS (SELECT 1 FROM clockgrove.worlds WHERE tenant_id = $1 AND world_id = $2)
          AND EXISTS (SELECT 1 FROM clockgrove_management.identity_links
                       WHERE issuer = $3 AND subject = $4 AND principal_id = $5) AS present`,
      [
        scope.tenantId,
        scope.worldId,
        testOwner.issuer,
        testOwner.subject,
        FIXTURE_TEST_OWNER_PRINCIPAL,
      ],
    );
    if (existing.rows[0]?.present === true) return "present";
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES ($1, 'fixture') ON CONFLICT DO NOTHING`,
      [scope.tenantId],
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
    await client.query(
      principalRows(
        "fixture-test-owner",
        FIXTURE_TEST_OWNER_PRINCIPAL,
        testOwner.issuer,
        testOwner.subject,
        scope,
        spaces,
        OWNER_GRANTS,
        OWNER_CEILING,
      ),
    );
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
