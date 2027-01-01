import type { InstalledVisitorPolicy, RuntimeAuthorizationContext } from "@clockgrove/application";
import { authorizedRead, type PostgreSqlClient } from "./postgres-transaction.js";
import { record, text } from "./postgres-world-command.js";
import type { InstalledWorldResources } from "./postgres-world-owner.js";

export type PackIdentity = Pick<InstalledWorldResources, "packId" | "packVersion" | "contentHash">;
export type PackFacts = NonNullable<InstalledVisitorPolicy["facts"]>;
interface PackContent {
  readonly resources: InstalledWorldResources["resources"];
  readonly facts: PackFacts;
}

// Decision: eight complete packs per isolate leaves room for several worlds and their updates.
// Map insertion order is FIFO. Hits never promote a pack. Only publish completed reads. A cancelled
// Worker request can leave its socket promise pending forever.
const PACK_LIMIT = 8;
const packs = new Map<string, PackContent>();

/** For a fresh identity from act preparation, which ran in its own transaction. */
export function heldContent(hash: string) {
  return packs.get(hash);
}

/** With a pack identity read under row security. Supply authorization for a standalone read.
 * Never expose the retained byte arrays or fact objects to consumers. */
export async function contentFor(
  client: PostgreSqlClient,
  tenantId: string,
  pack: PackIdentity,
  authorization?: RuntimeAuthorizationContext,
) {
  const hash = pack.contentHash;
  const held = packs.get(hash);
  if (held) return held;
  const content = await loadContent(client, tenantId, pack, authorization);
  return holdContent(hash, content);
}

/** Keep each pack omitted from a place load available through the round trip, even on eviction. */
export function heldPacks(): ReadonlyMap<string, PackContent> {
  return new Map(packs);
}

export function holdContent(hash: string, content: PackContent) {
  // Another request may have filled the slot while this one read from its own connection.
  const existing = packs.get(hash);
  if (existing) return existing;
  if (packs.size === PACK_LIMIT) packs.delete(packs.keys().next().value!);
  packs.set(hash, content);
  return content;
}

async function loadContent(
  client: PostgreSqlClient,
  tenantId: string,
  pack: PackIdentity,
  authorization?: RuntimeAuthorizationContext,
): Promise<PackContent> {
  const key = [tenantId, pack.packId, pack.packVersion];
  const resourcesSql = `SELECT resource_kind, resource_id, resource_version, path, sha256, content
       FROM clockgrove_birth.pack_artifact_resources
      WHERE tenant_id=$1 AND pack_id=$2 AND pack_version=$3 ORDER BY path`;
  const factsSql = `SELECT authoring_declarations->'facts' AS facts FROM clockgrove_birth.pack_artifacts
      WHERE tenant_id=$1 AND pack_id=$2 AND pack_version=$3 AND content_hash=$4`;
  // Keep bytea on the native wire and send the declarations only once.
  const result = authorization
    ? await authorizedRead(
        client,
        authorization,
        `
      SELECT resource.*, CASE WHEN row_number() OVER (ORDER BY path)=1 THEN artifact.facts END AS facts
      FROM (${factsSql} AND tenant_id=caller.tenant) artifact
      CROSS JOIN (${resourcesSql}) resource ORDER BY path`,
        [...key, pack.contentHash],
      )
    : await client.query(resourcesSql, key);
  if (authorization && !result.rows.length) throw new Error("Missing installed pack resources");
  const declarations = authorization
    ? result
    : await client.query(factsSql, [...key, pack.contentHash]);
  const facts = (declarations.rows[0] as { facts?: unknown } | undefined)?.facts;
  return decodePackContent(result.rows, facts);
}

export function alarmContent(hash: string, rows: unknown, facts: unknown) {
  const held = heldContent(hash);
  if (held) return held;
  if (!Array.isArray(rows) || !rows.length) throw new Error("Missing alarm pack resources");
  return holdContent(hash, decodePackContent(rows, facts));
}

export function decodePackContent(rows: readonly unknown[], facts: unknown): PackContent {
  const resources = rows.map((value) => {
    const stored = record(value, "installed resource");
    const content =
      typeof stored.content === "string" ? Buffer.from(stored.content, "base64") : stored.content;
    const version = stored.resource_version;
    if (!(content instanceof Uint8Array) || typeof version !== "number")
      throw new TypeError("PostgreSQL returned a malformed installed resource");
    return {
      kind: text(stored, "resource_kind"),
      id: text(stored, "resource_id"),
      version,
      path: text(stored, "path"),
      sha256: text(stored, "sha256"),
      content: new Uint8Array(content),
    };
  });
  return {
    resources,
    facts: !Array.isArray(facts)
      ? []
      : facts.map((value) => {
          const fact = record(value, "installed plain fact");
          return {
            subject: text(fact, "subject"),
            fact: text(fact, "fact"),
            value: fact.value,
            ...(fact.secret === true && { secret: true as const }),
          };
        }),
  };
}

/** Same visitor policy keys as DECLARES_GAMES_SQL, for a place loading its installation. */
export async function declaresGames(
  client: PostgreSqlClient,
  tenantId: string,
  installation: Readonly<Record<string, unknown>>,
  authorization?: RuntimeAuthorizationContext,
) {
  if (installation.content_hash == null) return false;
  const { resources } = await contentFor(
    client,
    tenantId,
    {
      packId: text(installation, "pack_id"),
      packVersion: text(installation, "pack_version"),
      contentHash: text(installation, "content_hash"),
    },
    authorization,
  );
  return packDeclaresGames(resources);
}

export function packDeclaresGames(resources: PackContent["resources"]) {
  return resources.some(({ kind, content }) => {
    if (kind !== "policies") return false;
    const policy = JSON.parse(new TextDecoder().decode(content));
    return (
      policy?.type === "clockgrove.visitor-policy" && ("games" in policy || "holdings" in policy)
    );
  });
}
