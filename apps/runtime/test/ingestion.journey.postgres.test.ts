import { createHash } from "node:crypto";

import {
  type IngestionPorts,
  type IngestionTransition,
  type IngestionWorkflowEnvelope,
  runIngestionWorkflow,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlIngestionStore,
  PostgreSqlWorldAuthorizationReader,
  WebCryptoKeyring,
} from "@clockgrove/persistence";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  applyMigrations,
  applySqlFile,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { DeterministicTestAuthProvider } from "../local/test-auth.js";
import { ingestionPort } from "../src/ingestion.js";
import { RuntimeWorker } from "../src/worker.js";
import { observationAuthenticator } from "./living-hall-fixture.js";
import { type DatabaseFixture, holdCluster, truthOf, withClient } from "./world-fixture.js";

// One migrated, seeded database: principal-a of tenant-a holds `runtime:world-ingest` with the ceiling
// public_scene + conversation; principal-b of tenant-b holds no ingest grant.
let cluster: Awaited<ReturnType<typeof holdCluster>>;
let truth: (sql: string) => Promise<string>;
let worker: RuntimeWorker;
let keyring: WebCryptoKeyring;
let starter: (envelope: IngestionWorkflowEnvelope) => Promise<unknown>;
let started: IngestionWorkflowEnvelope | undefined;
const healthy = (client: PostgreSqlClient): IngestionPorts => ({
  store: new PostgreSqlIngestionStore(client),
  artifacts: new PostgreSqlArtifactStore(client, { keyring }),
});
const run = (envelope: IngestionWorkflowEnvelope, wrap = (ports: IngestionPorts) => ports) =>
  withClient(cluster.fixture.environment, (client) =>
    runIngestionWorkflow(envelope, wrap(healthy(client)), { sleep: async () => undefined }),
  );
const realRun = (envelope: IngestionWorkflowEnvelope) => run(envelope);

beforeAll(async () => {
  cluster = await holdCluster(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    await applySqlFile(fixture.tools, fixture.environment, "tests/database/seed.sql");
  });
  truth = truthOf(cluster.fixture);
  const environment = cluster.fixture.environment;
  keyring = await WebCryptoKeyring.fromJson(
    JSON.stringify({
      version: 1,
      current: "test-kek",
      keys: { "test-kek": Buffer.alloc(32, 5).toString("base64url") },
    }),
  );
  const provider = new DeterministicTestAuthProvider(() => 100);
  for (const name of ["a", "b"]) {
    const identity = { provider: "test-auth", environment: "local", subject: `subject-${name}` };
    const principal = decodeOpaqueId(`principal-${name}`, "PrincipalId");
    provider.linkAccount(
      identity,
      decodeOpaqueId(`identity-${name}`, "ExternalIdentityId"),
      principal,
    );
    provider.applyEvent({
      eventId: `session-${name}`,
      revision: 1,
      credential: `session-${name}`,
      identity,
      expiresAt: 200,
      revoked: false,
    });
  }
  const authenticator = observationAuthenticator(provider, {
    resolveWorld: (principal, scope) =>
      withClient(
        environment,
        (client) => new PostgreSqlWorldAuthorizationReader(client).resolveWorld(principal, scope),
        "clockgrove",
        "clockgrove_world_reader",
      ),
  });
  starter = realRun;
  worker = new RuntimeWorker(authenticator, {
    getSpace: () => {
      throw new Error("ingestion routes no space owner");
    },
    ingestion: ingestionPort({
      withStore: (operation) =>
        withClient(environment, (client) => operation(new PostgreSqlIngestionStore(client))),
      startWorkflow: async (envelope) => {
        started = envelope;
        await starter(envelope);
      },
    }),
  });
}, 120_000);

afterAll(() => cluster?.close());

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const frame = (parts: readonly string[]) =>
  parts.map((part) => `${Buffer.byteLength(part)}:${part}`).join("|");
const SCOPE = {
  tenantId: "tenant-a",
  worldId: "world-a",
  timelineId: "timeline-a",
  spaceId: "space-a",
};
const SYSTEM = "system:world:world-a";

/** The documented request ID: sorted targets joined by commas. */
const requestIdOf = (text: string, key: string, targets = ["space-a"]) =>
  `ingestion:${sha(frame(["clockgrove-ingestion-request-v1", "principal-a", "world-a", sha(text), "timeline-a", "space-a", targets.join(","), key]))}`;
const artifactIdOf = (text: string, privacyClass = "conversation") =>
  `ingestion-source:${sha(text)}:${sha(frame(["clockgrove-ingestion-artifact-v1", "world-a", "timeline-a", "space-a", privacyClass])).slice(0, 32)}`;

const body = (text: string | Buffer, key: string, change: Record<string, unknown> = {}) => ({
  version: 1,
  ...SCOPE,
  targetSpaceIds: ["space-a"],
  privacyClass: "conversation",
  authorityMode: "participant-testimony",
  retention: "durable",
  refresh: "none",
  clientRequestKey: key,
  source: { mediaType: "text/plain", contentBase64: Buffer.from(text).toString("base64") },
  ...change,
});

async function post(payload: unknown, credential = "session-a") {
  const response = await worker.fetch(
    new Request("http://local.test/v1/runtime/ingestion/requests", {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
    }),
  );
  return { status: response.status, body: await response.json() };
}

// Read as the database owner, so RLS hides nothing.
const row = (id: string) =>
  truth(
    `SELECT state||' '||coalesce(failed_step,'-')||' '||coalesce(rejection_reason,'-')||' '||coalesce(artifact_id,'-') FROM clockgrove.ingestion_requests WHERE request_id='${id}'`,
  );
const events = (id: string) =>
  truth(
    `SELECT string_agg(e.sequence||' '||e.to_state||' '||e.principal_id||' '||r.status||' '||d.outcome, ',' ORDER BY e.sequence)
       FROM clockgrove.ingestion_events e
       JOIN clockgrove.command_receipts r ON r.tenant_id=e.tenant_id AND r.command_id=e.command_id
       JOIN clockgrove.authority_decisions d ON d.tenant_id=e.tenant_id AND d.authority_decision_id=e.authority_decision_id
      WHERE e.request_id='${id}'`,
  );
const receipts = (id: string) =>
  truth(
    `SELECT count(*) FROM clockgrove.command_receipts WHERE command_id LIKE 'trusted:ingestion:${id}:%'`,
  );
const artifact = (id: string) =>
  truth(
    `SELECT count(*)||' '||coalesce(min(encryption),'-') FROM clockgrove.artifact_references WHERE artifact_id='${id}'`,
  );
const rows = () =>
  truth(
    "SELECT (SELECT count(*) FROM clockgrove.ingestion_requests)||' '||(SELECT count(*) FROM clockgrove.ingestion_events)||' '||(SELECT count(*) FROM clockgrove.artifact_references)||' '||(SELECT count(*) FROM clockgrove.command_receipts)",
  );
const AVAILABLE_EVENTS = [
  "1 requested principal-a committed allow",
  `2 policy_validated ${SYSTEM} committed allow`,
  `3 artifact_stored ${SYSTEM} committed allow`,
  `4 available ${SYSTEM} committed allow`,
].join(",");

it("accepts a text source with 202 and carries it to available through attributed, allowed transitions", async () => {
  const id = requestIdOf("alpha source", "alpha");
  expect(await post(body("alpha source", "alpha"))).toEqual({
    status: 202,
    body: { requestId: id, state: "requested" },
  });
  expect(await row(id)).toBe(`available - - ${artifactIdOf("alpha source")}`);
  expect(await events(id)).toBe(AVAILABLE_EVENTS);
  expect(await receipts(id)).toBe("4");
  expect(await artifact(artifactIdOf("alpha source"))).toBe("1 aes-256-gcm-v1");
}, 60_000);

it("records a second request for the same bytes and scope over one artifact, answers an exact repeat, and refuses a changed body", async () => {
  const first = requestIdOf("beta source", "beta-1");
  const second = requestIdOf("beta source", "beta-2");
  expect((await post(body("beta source", "beta-1"))).body).toEqual({
    requestId: first,
    state: "requested",
  });
  expect((await post(body("beta source", "beta-2"))).body).toEqual({
    requestId: second,
    state: "requested",
  });
  expect([await row(first), await row(second)]).toEqual([
    `available - - ${artifactIdOf("beta source")}`,
    `available - - ${artifactIdOf("beta source")}`,
  ]);
  expect(await artifact(artifactIdOf("beta source"))).toBe("1 aes-256-gcm-v1");
  const before = await rows();
  expect(await post(body("beta source", "beta-1"))).toEqual({
    status: 202,
    body: { requestId: first, state: "available" },
  });
  expect(await post(body("beta source", "beta-1", { privacyClass: "public_scene" }))).toEqual({
    status: 409,
    body: { error: "ingestion_request_conflict" },
  });
  expect(await rows()).toBe(before);
}, 60_000);

it("refuses an unsupported media type with 415 and an oversized source with 413, writing nothing", async () => {
  const before = await rows();
  const png = body("x", "png", {
    source: { mediaType: "image/png", contentBase64: "iVBORw0KGgo=" },
  });
  expect(await post(png)).toEqual({ status: 415, body: { error: "unsupported_media_type" } });
  expect(await post(body(Buffer.alloc(20 * 1024 * 1024 + 1, 0x61), "huge"))).toEqual({
    status: 413,
    body: { error: "source_too_large" },
  });
  expect(await rows()).toBe(before);
}, 60_000);

it("rejects with typed reasons and refuses a principal without the ingest grant", async () => {
  // A class outside the ceiling cannot even be requested; the policy step judges the live ceiling,
  // so a ceiling narrowed after the request rejects it.
  const ceiling = (classes: string) =>
    truth(
      `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":[${classes}]}' WHERE principal_id='principal-a'`,
    );
  starter = async () => undefined;
  await post(body("gamma class", "class"));
  await ceiling('"public_scene"');
  await run(started!);
  await ceiling('"public_scene","conversation"');
  starter = realRun;
  const cases = [
    ["class", {}, ["space-a"], "privacy_class_not_granted"],
    ["creator", { authorityMode: "creator-reference" }, ["space-a"], "authority_mode_not_granted"],
    [
      "target",
      { targetSpaceIds: ["space-unknown", "space-a"] },
      ["space-a", "space-unknown"],
      "target_scope_not_readable",
    ],
  ] as const;
  for (const [key, change, targets, reason] of cases) {
    const id = requestIdOf(`gamma ${key}`, key, [...targets]);
    expect(await post(body(`gamma ${key}`, key, change))).toEqual({
      status: 202,
      body: { requestId: id, state: key === "class" ? "rejected" : "requested" },
    });
    expect(await row(id)).toBe(`rejected - ${reason} -`);
    expect(await events(id)).toBe(
      `1 requested principal-a committed allow,2 rejected ${SYSTEM} committed allow`,
    );
  }
  const before = await rows();
  const foreign = {
    ...body("delta", "delta"),
    tenantId: "tenant-b",
    worldId: "world-b",
    timelineId: "timeline-b",
    spaceId: "space-b",
    targetSpaceIds: ["space-b"],
  };
  const refused = { status: 403, body: { error: "authorization_refused" } };
  expect(await post(foreign, "session-b")).toEqual(refused);
  expect(await post(body("delta", "delta", { privacyClass: "operator_evidence" }))).toEqual(
    refused,
  );
  expect(await rows()).toBe(before);
}, 60_000);

/** A process killed right after the transition into `point` commits: every later call fails. */
function killedAfter(point: string) {
  return (ports: IngestionPorts): IngestionPorts => {
    let dead = false;
    const store = new Proxy(ports.store, {
      get: (target, name) => {
        const method = Reflect.get(target, name) as (...args: unknown[]) => Promise<unknown>;
        return async (...args: unknown[]) => {
          if (dead) throw new Error("crash");
          const result = await method.apply(target, args);
          if (name === "transition" && (args[2] as IngestionTransition).to === point) {
            dead = true;
            throw new Error("crash");
          }
          return result;
        };
      },
    });
    return { ...ports, store };
  };
}

it("resumes a workflow killed after any transition to the same final state, and fails a step after 4 attempts", async () => {
  try {
    starter = async () => undefined;
    for (const point of ["requested", "policy_validated", "artifact_stored"]) {
      const text = `epsilon ${point}`;
      const id = requestIdOf(text, point);
      expect((await post(body(text, point))).body).toEqual({ requestId: id, state: "requested" });
      const envelope = started!;
      if (point !== "requested")
        await expect(run(envelope, killedAfter(point))).rejects.toThrow("crash");
      expect((await row(id)).split(" ")[0]).toBe(point);
      expect(await run(envelope)).toBe("available");
      expect(await events(id)).toBe(AVAILABLE_EVENTS);
      expect(await receipts(id)).toBe("4");
      expect(await artifact(artifactIdOf(text))).toBe("1 aes-256-gcm-v1");
    }
    let puts = 0;
    starter = (envelope) =>
      run(envelope, (ports) => ({
        ...ports,
        artifacts: new Proxy(ports.artifacts, {
          get: () => async () => {
            puts += 1;
            throw new Error("artifact store down");
          },
        }),
      }));
    const failed = requestIdOf("zeta", "zeta-1");
    expect((await post(body("zeta", "zeta-1"))).status).toBe(202);
    expect(puts).toBe(4);
    expect(await row(failed)).toBe("failed store - -");
    expect(await events(failed)).toBe(
      `1 requested principal-a committed allow,2 policy_validated ${SYSTEM} committed allow,3 failed ${SYSTEM} committed allow`,
    );
    expect(await artifact(artifactIdOf("zeta"))).toBe("0 -");
    starter = realRun;
    const retried = requestIdOf("zeta", "zeta-2");
    expect((await post(body("zeta", "zeta-2"))).body).toMatchObject({ requestId: retried });
    expect(await row(retried)).toBe(`available - - ${artifactIdOf("zeta")}`);
    expect(await artifact(artifactIdOf("zeta"))).toBe("1 aes-256-gcm-v1");
  } finally {
    starter = realRun;
  }
}, 90_000);
