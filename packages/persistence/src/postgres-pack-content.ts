import type { InstalledVisitorPolicy } from "@clockgrove/application";
import type { PostgreSqlClient } from "./postgres-transaction.js";
import { record, text } from "./postgres-world-command.js";
import type { InstalledWorldResources } from "./postgres-world-owner.js";

export type PackIdentity = Pick<InstalledWorldResources, "packId" | "packVersion" | "contentHash">;
export type PackFacts = NonNullable<InstalledVisitorPolicy["facts"]>;
interface PackContent {
  readonly resources: InstalledWorldResources["resources"];
  readonly facts: PackFacts;
}

// Decision: eight complete packs per isolate leaves room for several worlds and their updates.
// Map insertion order is FIFO. Hits never promote a pack. Share concurrent misses, but keep
// only the content after loading (no client, authorization, installation or request promise).
const PACK_LIMIT = 8;
const packs = new Map<string, PackContent | Promise<PackContent>>();

/** For a fresh identity from act preparation, which ran in its own transaction. */
export function heldContent(hash: string) {
  return packs.get(hash);
}

/** Inside the caller's transaction, with a pack identity read under its row security.
 * Never expose the retained byte arrays or fact objects to consumers. */
export async function contentFor(client: PostgreSqlClient, tenantId: string, pack: PackIdentity) {
  const hash = pack.contentHash;
  const held = packs.get(hash);
  if (held) return held;
  const loading = loadContent(client, tenantId, pack);
  if (packs.size === PACK_LIMIT) packs.delete(packs.keys().next().value!);
  packs.set(hash, loading);
  try {
    const content = await loading;
    if (packs.get(hash) === loading) packs.set(hash, content);
    return content;
  } catch (error) {
    if (packs.get(hash) === loading) packs.delete(hash);
    throw error;
  }
}

async function loadContent(
  client: PostgreSqlClient,
  tenantId: string,
  pack: PackIdentity,
): Promise<PackContent> {
  const key = [tenantId, pack.packId, pack.packVersion];
  const result = await client.query(
    `SELECT resource_kind, resource_id, resource_version, path, sha256, content
       FROM clockgrove_birth.pack_artifact_resources
      WHERE tenant_id=$1 AND pack_id=$2 AND pack_version=$3 ORDER BY path`,
    key,
  );
  const resources = result.rows.map((value) => {
    const stored = record(value, "installed resource");
    const content = stored.content;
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
  const declarations = await client.query(
    `SELECT authoring_declarations->'facts' AS facts FROM clockgrove_birth.pack_artifacts
      WHERE tenant_id=$1 AND pack_id=$2 AND pack_version=$3 AND content_hash=$4`,
    [...key, pack.contentHash],
  );
  const facts = (declarations.rows[0] as { facts?: unknown } | undefined)?.facts;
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
) {
  if (installation.content_hash == null) return false;
  const { resources } = await contentFor(client, tenantId, {
    packId: text(installation, "pack_id"),
    packVersion: text(installation, "pack_version"),
    contentHash: text(installation, "content_hash"),
  });
  return resources.some(({ kind, content }) => {
    if (kind !== "policies") return false;
    const policy = JSON.parse(new TextDecoder().decode(content));
    return (
      policy?.type === "clockgrove.visitor-policy" && ("games" in policy || "holdings" in policy)
    );
  });
}
