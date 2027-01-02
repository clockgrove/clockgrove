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

import type { compareDatabaseFlights } from "./database-distance.js";
import { ownerObjectName, runtimeRouteName } from "./routing.js";
import type { TrustedRuntimeRequestAuthenticator } from "./trusted-composition.js";

// The fixed messages qualification probes and their database client throw.
const QUALIFICATION_ERRORS = new Set([
  "Database interruption recovery unverified",
  "Database pool reuse unobserved",
  "Expected an interrupted database session",
  "Missing service probe",
  "Missing transaction identity",
  "Service probe incomplete",
  "PostgreSQL connection failed",
  "PostgreSQL query failed",
  "Missing qualification identity",
  "Missing route probe",
  "Unexpected SpaceDO route or deployment",
  "Unpaired SpaceDO checkpoints",
  "Route qualification unavailable",
  "Missing checkpoint or unchanged SpaceDO",
  "Placement observation failed",
  "Missing placement observation",
  "Missing Workflow binding",
  "Unexpected qualification Workflow status",
  "Workflow did not resume the saved step",
  "Load qualification unavailable",
  "Storm already armed",
  "Storm alarm failed",
  "Storm alarm missed",
  "No overdue clock work",
  "Storm command refused",
  "Incomplete catch-up",
  "Qualification command refused",
  "Empty qualification load",
]);

// One log line for a failed probe: only the probes' own fixed messages are logged, anything else is
// named by its class, and a SQLSTATE is a fixed five-character class, never query text or a value.
export function qualificationFailure(route: string, error: unknown) {
  const message = error instanceof Error ? error.message : "";
  const code = (error as { code?: unknown } | null)?.code;
  return JSON.stringify({
    event: "qualification_failed",
    route,
    error: QUALIFICATION_ERRORS.has(message)
      ? message
      : error instanceof Error
        ? error.name
        : "unknown",
    ...(typeof code === "string" && /^[0-9A-Z]{5}$/u.test(code) ? { code } : {}),
  });
}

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

export type QualificationOwner = Awaited<ReturnType<typeof qualificationOwner>>;

// Only the egress colo is evidence. Never retain or forward the rest of the trace.
export async function observePlacement() {
  const response = await fetch("https://www.cloudflare.com/cdn-cgi/trace", {
    // Workers reject redirect: "error" without the fetch_redirect_error flag; a 3xx is not ok here.
    redirect: "manual",
    signal: AbortSignal.timeout(5_000), // Leave most of the staging transport deadline for route checks.
  });
  if (!response.ok) throw new Error("Placement observation failed");
  const colo = /^colo=([A-Z]{3})$/mu.exec(await response.text())?.[1];
  if (!colo) throw new Error("Missing placement observation");
  return colo;
}

interface PlacementProbe {
  qualificationPlacement?(
    scope: QualificationOwner["scope"],
    context: QualificationOwner["context"],
  ): Promise<{
    readonly route: string | undefined;
    readonly colo: string | null;
    readonly databaseRoundTripMs: number;
  }>;
}

/**
 * Where the owner of `owner.scope`'s space runs, as that owner observes it (the egress colo), for
 * the busy-place measurement (scripts/ci/qualify-busy-place-staging.mjs): a location hint is only
 * a request, so a badly placed owner shows here and not in the hint. `databaseRoundTripMs` is the
 * owner's own measurement of its median round trip to the database.
 */
export async function qualifyPlacement(
  owner: QualificationOwner,
  space: (name: string) => PlacementProbe,
) {
  const route = await runtimeRouteName("space", owner.scope);
  const stub = space(route);
  if (!stub.qualificationPlacement) throw new Error("Missing placement probe");
  const observation = await stub.qualificationPlacement(owner.scope, owner.context);
  if (observation.route !== route) throw new Error("Unexpected SpaceDO route");
  return {
    route,
    colo: observation.colo,
    databaseRoundTripMs: observation.databaseRoundTripMs,
  };
}

/**
 * Creates one new space owner that no world uses, and answers where it runs and its median timings
 * for one and three statements. Like a candidate of `planOwnerReplacement`, it uses a fresh seat
 * and stores nothing. `space` decides how it is created.
 */
export async function qualifyOwnerPlacement(
  owner: QualificationOwner,
  space: (name: string) => {
    qualificationOwnerPlacement?(
      scope: QualificationOwner["scope"],
      context: QualificationOwner["context"],
    ): Promise<{ colo: string | null } & Awaited<ReturnType<typeof compareDatabaseFlights>>>;
  },
) {
  const route = await runtimeRouteName("space", owner.scope);
  const probe = space(ownerObjectName(route, crypto.randomUUID()));
  if (!probe.qualificationOwnerPlacement) throw new Error("Missing placement probe");
  return probe.qualificationOwnerPlacement(owner.scope, owner.context);
}

interface RouteProbe {
  qualificationRoute?(
    scope: QualificationOwner["scope"],
    context: QualificationOwner["context"],
    candidate: string,
    nonce: string | null,
  ): Promise<{
    readonly route: string | undefined;
    readonly colo?: string;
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

interface ProbeInstance {
  status(): Promise<{ readonly status: string; readonly output?: unknown }>;
  terminate(): Promise<void>;
  sendEvent(event: { type: string; payload: string }): Promise<void>;
}

export interface ProbeBinding {
  get?(id: string): Promise<ProbeInstance>;
}

// Two observation phases share the 30 s transport budget. Allow 10 s each
// and reserve the last third for auth, route RPC, creation and event delivery.
async function observeWorkflow(
  instance: ProbeInstance,
  expected: string,
  accept?: (status: { status: string }) => boolean,
) {
  for (let second = 0; second <= 10; second++) {
    if (second) await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
    const result = await instance.status();
    if (result.status === expected || accept?.(result)) return result.output;
    if (["errored", "terminated", "complete"].includes(result.status)) break;
  }
  throw new Error("Unexpected qualification Workflow status");
}

export async function qualifyDeployment(
  binding: ProbeBinding & {
    create(input: {
      id: string;
      params: import("./workflows.js").WorkflowShellInput;
    }): Promise<unknown>;
  },
  current: Awaited<ReturnType<typeof qualifyRoutes>>["current"],
  start: boolean,
  localCheckpoint?: (status: object, expected: string) => boolean,
) {
  const { candidate, nonce, version: before } = current.checkpoint;
  const { version } = current;
  const open = async (purpose: string) => {
    if (!binding.get) throw new Error("Missing Workflow binding");
    const id = `wave3-${purpose}-${nonce}`;
    if (start) {
      const params = {
        applicationRunId: decodeOpaqueId(id, "RunId"),
        payload: null,
        wave3: { candidate, nonce },
      };
      await binding.create({ id, params });
    }
    const instance = await binding.get(id);
    await observeWorkflow(
      instance,
      "waiting",
      localCheckpoint
        ? (status) =>
            status.status === "running" &&
            localCheckpoint(status, `${candidate}:${nonce}:${before}`)
        : // Hosted Workflows report a parked instance as queued or running for minutes before
          // `waiting` (as for Wave 7's authoring run). The finish's `replayed:` result, which carries
          // the checkpoint's own deployment version, proves the checkpoint ran before the redeploy.
          ({ status }) => status === "queued" || status === "running",
    );
    return instance;
  };
  const [resume, cancel] = await Promise.all([open("resume"), open("cancel")]);
  if (start) return { candidate, nonce, version, workflow: "waiting" };
  // Only a parked instance replays its saved step on the next deployment's code: one still resident
  // when the event arrives continues in memory and proves no replay (staging returned `continued`
  // twice when the finish came five minutes after the start). Hosted Workflows report `waiting` once
  // the instance is parked, so the caller retries until then.
  if (!localCheckpoint && (await resume.status()).status !== "waiting")
    return { candidate, nonce, version, workflow: "resident" };
  await cancel.terminate();
  await resume.sendEvent({ type: "redeployed", payload: nonce });
  const [result] = await Promise.all([
    observeWorkflow(resume, "complete"),
    observeWorkflow(cancel, "terminated"),
  ]);
  if (result !== `replayed:${candidate}:${nonce}:${before}:${nonce}`)
    throw new Error("Workflow did not resume the saved step");
  return { candidate, nonce, version, workflow: "replayed" };
}
