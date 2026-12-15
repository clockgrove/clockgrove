import {
  ArtifactIntegrityError,
  type RuntimeAuthorizationContext,
  type RuntimeAuthorizationScope,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  ARTIFACT_INLINE_LIMIT_BYTES,
  lowercaseHex,
  type PostgreSqlArtifactStore,
  type PostgreSqlClient,
  type R2BucketLike,
  type R2ObjectEraser,
  sha256Hex,
  withAtomicWorldCommands,
} from "@clockgrove/persistence";

import { runtimeRouteName } from "./routing.js";
import type { TrustedRuntimeRequestAuthenticator } from "./trusted-composition.js";

export async function qualificationOwner(
  request: Request,
  auth: TrustedRuntimeRequestAuthenticator,
  staging: boolean,
) {
  const identified = await auth.identifyWith(request, async () => {
    const body: unknown = await request.json();
    if (typeof body !== "object" || !body) throw new Error("Missing scope");
    return { ...body, commandId: crypto.randomUUID() };
  });
  if (
    staging
      ? identified.principalId !== "principal-test-owner" ||
        identified.identity.authentication.issuer !==
          "https://staging.clockgrove.dev/fixture-test-issuer"
      : identified.principalId !== "principal-runtime"
  )
    throw new Error("Fixture owner required");
  const context = await auth.authorize(identified, undefined, "runtime:world-operate");
  return { context, scope: identified.scope };
}

// R2 allows one write per second per key: https://developers.cloudflare.com/r2/api/error-codes/
function waitForNextR2Write() {
  return new Promise<void>((resolve) => setTimeout(resolve, 1_000));
}

export async function qualifyArtifactSpill(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: RuntimeAuthorizationScope,
  bucket: R2BucketLike & R2ObjectEraser,
  compose: (transaction: PostgreSqlClient) => PostgreSqlArtifactStore,
) {
  const bytes = new Uint8Array(ARTIFACT_INLINE_LIMIT_BYTES + 1).fill(32);
  // Salt the content address independently of every request field and concurrent probe.
  bytes.set(new TextEncoder().encode(crypto.randomUUID()));
  const hash = await sha256Hex(bytes);
  const key = `ephemeral/${lowercaseHex(new TextEncoder().encode(scope.tenantId))}/sha256/${hash}`;
  const artifactId = decodeOpaqueId(`qualification-wave2-${crypto.randomUUID()}`, "ArtifactId");
  // Artifact references are append-only. Keep the real store's put and both reads
  // on a single scoped connection and roll back even on the success path.
  const rollback = new Error("End qualification transaction");
  let attempted = false;
  try {
    await withAtomicWorldCommands(client, authorization, async (transaction) => {
      const result = await transaction.query(
        `SELECT partition_id FROM clockgrove.timeline_partitions
         WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4`,
        [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId],
      );
      const row = result.rows[0] as { partition_id: string } | undefined;
      const partitionId = decodeOpaqueId(row?.partition_id, "PartitionId");
      const locator = { ...scope, partitionId, artifactId };
      const store = compose(transaction);
      const mediaType = "text/plain";
      attempted = true;
      await store.put(authorization, {
        ...locator,
        bytes,
        mediaType,
        privacyClass: "public_scene",
        retentionClass: "ephemeral",
      });
      const read = await store.get(authorization, locator);
      if (read.ref.contentHash !== `sha256:${hash}` || (await sha256Hex(read.bytes)) !== hash)
        throw new Error("Unexpected artifact");
      bytes[0] = 0;
      await waitForNextR2Write();
      await bucket.put(key, bytes, {
        sha256: await sha256Hex(bytes),
        httpMetadata: { contentType: mediaType },
      });
      try {
        await store.get(authorization, locator);
      } catch (error) {
        if (
          error instanceof ArtifactIntegrityError &&
          error.artifactId === artifactId &&
          error.reason === "hash"
        )
          throw rollback;
        throw error;
      }
      throw new Error("Corruption accepted");
    });
  } catch (error) {
    if (error !== rollback) throw error;
    return { byteLength: bytes.byteLength, verified: true, corruption: "hash" };
  } finally {
    if (attempted) {
      await waitForNextR2Write();
      await bucket.delete(key);
    }
  }
  throw new Error("Expected qualification rollback");
}

export interface RouteCheckpoint {
  readonly candidate: string;
  readonly nonce: string;
  readonly version: string;
  readonly instance: string;
}

type QualificationOwner = Awaited<ReturnType<typeof qualificationOwner>>;

interface RouteProbe {
  qualificationRoute?(
    scope: QualificationOwner["scope"],
    context: QualificationOwner["context"],
    candidate: string,
    nonce: string | null,
  ): Promise<{
    readonly route: string | undefined;
    readonly guard: "current" | "refused";
    readonly checkpoint: RouteCheckpoint;
    readonly instance: string;
    readonly version: string;
  }>;
}

export async function qualifyRoutes(
  owner: QualificationOwner,
  candidate: string | null,
  start: boolean,
  version: string | undefined,
  space: (name: string) => RouteProbe,
) {
  if (!candidate || !/^[a-f0-9]{40}$/u.test(candidate) || !version)
    throw new Error("Missing qualification identity");
  const route = await runtimeRouteName("space", owner.scope);
  const nonce = start ? crypto.randomUUID() : null;
  const observe = async (name: string, expected: "current" | "refused") => {
    const stub = space(name);
    if (!stub.qualificationRoute) throw new Error("Missing route probe");
    const observation = await stub.qualificationRoute(owner.scope, owner.context, candidate, nonce);
    if (
      observation.route !== name ||
      observation.guard !== expected ||
      observation.version !== version
    )
      throw new Error("Unexpected SpaceDO route or deployment");
    return observation;
  };
  const current = await observe(route, "current");
  // A same-head redeploy keeps the current derivation. Exercise the old visible
  // name format on the same digest without changing canonical routing.
  const superseded = await observe(route.replace(/^v1-/u, "v0-"), "refused");
  if (
    current.checkpoint.nonce !== superseded.checkpoint.nonce ||
    current.checkpoint.version !== superseded.checkpoint.version ||
    current.instance === superseded.instance ||
    current.checkpoint.instance === superseded.checkpoint.instance
  )
    throw new Error("Unpaired SpaceDO checkpoints");
  return { current, superseded };
}
