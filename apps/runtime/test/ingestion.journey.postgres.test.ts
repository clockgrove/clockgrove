// test-tier: 1
// test-seconds: 9.1
// test-claim: Carries a source to available through attributed transitions and scoped,
//   duplicate-safe lexical indexing, proves source and captured-observation provenance and replay,
//   and removes failed and ended chunks
// test-reason: A real-stack journey (native owner, PostgreSQL, HTTP surface): runs after each merge
//   to main.

import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  ArtifactTombstonedError,
  decodeCanonicalNode,
  type IngestionPorts,
  type IngestionTransition,
  type IngestionWorkflowEnvelope,
  ingestionIndexMessage,
  ingestionSystemAuthorization,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  verifyPartitionReplay,
} from "@clockgrove/application";
import {
  decodeOpaqueId,
  EXTERNAL_OBSERVATION_POLICY_TYPE,
  type ExternalObservationPolicy,
  INGESTION_MAX_LIVE_SOURCES_PER_WORLD,
  INGESTION_MAX_REQUEST_BYTES,
  OPERATOR_AUTHORITY_MODES,
} from "@clockgrove/contracts";
import { AiSdkTranscriptionAdapter, ScriptedTranscriber } from "@clockgrove/model-gateway";
import {
  currentTrace,
  freshTraceId,
  ingestionArtifactStore,
  MemoryR2Bucket,
  PostgreSqlActorDocuments,
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlIngestionStore,
  PostgreSqlInspectorAudit,
  PostgreSqlJournalRangeSource,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldAuthorizationReader,
  PostgreSqlWorldProvisioningStore,
  WebCryptoKeyring,
  withClientTransaction,
} from "@clockgrove/persistence";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { parseBuffer } from "music-metadata";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  applyMigrations,
  applySqlFile,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { DeterministicTestAuthProvider } from "../local/test-auth.js";
import { IngestionWorkflow } from "../src/cloudflare-adapters.js";
import {
  type IngestionWorkflowParams,
  type RuntimeEnvironment,
  reconcileOpenIngestion,
  startIngestionWorkflow,
  worldReactionConsumers,
} from "../src/cloudflare-entry.js";
import { capturedObservationPorts } from "../src/external-observations.js";
import { ingestionDeletionPort, ingestionPort } from "../src/ingestion.js";
import {
  scriptedVoiceMemo,
  validateIngestionAudio,
  voiceMemoDuration,
} from "../src/ingestion-audio.js";
import { unpdfExtractor } from "../src/ingestion-pdf.js";
import { principalTranscription } from "../src/model-safety-identifier.js";
import { ingestionIndexConsumer } from "../src/queues.js";
import { ingestionWorkflowInstanceId } from "../src/routing.js";
import { RuntimeWorker } from "../src/worker.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { observationAuthenticator } from "./living-hall-fixture.js";
import {
  connectionString,
  type DatabaseFixture,
  holdCluster,
  packWorld,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

// One migrated, seeded database: principal-a of tenant-a holds `runtime:world-ingest` in space-a with
// the ceiling public_scene + conversation; principal-b of tenant-b holds no ingest grant.
let cluster: Awaited<ReturnType<typeof holdCluster>>;
let truth: (sql: string) => Promise<string>;
let worker: RuntimeWorker;
let keyring: WebCryptoKeyring;
// Every source is stored in the bucket and erased from it once tombstoned, as in production.
const bucket = new MemoryR2Bucket();
let starter: (envelope: IngestionWorkflowEnvelope) => Promise<unknown>;
let started: IngestionWorkflowEnvelope | undefined;
const indexConsumer = () =>
  worldReactionConsumers({
    HYPERDRIVE: { connectionString: connectionString(cluster.fixture.environment) },
  } as RuntimeEnvironment).cognitiveIndexing;
const healthy = (client: PostgreSqlClient): IngestionPorts => ({
  store: new PostgreSqlIngestionStore(client),
  artifacts: ingestionArtifactStore(client, { keyring, bucket, eraser: bucket }),
  pdf: unpdfExtractor,
  audioDuration: validateIngestionAudio,
  transcription: scriptedVoiceMemo,
  async enqueueIndex(messages) {
    await withClient(cluster.fixture.environment, async (queueClient) => {
      const store = new PostgreSqlIngestionStore(queueClient);
      const consumer = ingestionIndexConsumer((envelope, chunk) =>
        store.indexChunk(ingestionSystemAuthorization(envelope), envelope, chunk),
      );
      for (const message of messages) await consumer.consume(message, (body) => body);
      if (messages[0] !== undefined) await consumer.consume(messages[0], (body) => body);
    });
  },
});
type Wrap = (ports: IngestionPorts) => IngestionPorts;
/** The production Workflow class; only its ports are this test's, one connection per step attempt. */
class TestIngestionWorkflow extends IngestionWorkflow {
  readonly #wrap: Wrap;
  constructor(wrap: Wrap) {
    super(undefined as never, undefined as never);
    this.#wrap = wrap;
  }
  protected override withPorts<T>(operation: (ports: IngestionPorts) => Promise<T>): Promise<T> {
    return withClient(cluster.fixture.environment, (client) =>
      operation(this.#wrap(healthy(client))),
    );
  }
}
/**
 * Cloudflare's `step.do` without its delays and history: a step without config retries 5 times (the
 * platform default), one with config `retries.limit` times; a NonRetryableError is not retried.
 */
const step = {
  async do<T>(_name: string, config: unknown, callback?: () => Promise<T>): Promise<T> {
    const work = (callback ?? config) as () => Promise<T>;
    const limit =
      callback === undefined
        ? 5
        : (config as { readonly retries: { readonly limit: number } }).retries.limit;
    let last: unknown;
    for (let attempt = 0; attempt <= limit; attempt += 1) {
      try {
        return await work();
      } catch (error) {
        if ((error as Error).name === "NonRetryableError") throw error;
        last = error;
      }
    }
    throw last;
  },
};
const run = async (envelope: IngestionWorkflowEnvelope, wrap: Wrap = (ports) => ports) =>
  (
    await new TestIngestionWorkflow(wrap).run(
      { payload: { traceId: freshTraceId(), ...envelope } },
      step as never,
    )
  ).state;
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
  for (const name of ["a", "b", "later"]) {
    const identity = {
      provider: "test-auth",
      environment: "local",
      subject: `subject-${name}`,
    };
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
        environment.PGDATABASE,
        "clockgrove_world_reader",
      ),
  });
  starter = realRun;
  const ports = {
    withStore: <T>(operation: (store: PostgreSqlIngestionStore) => Promise<T>) =>
      withClient(environment, (client) => operation(new PostgreSqlIngestionStore(client))),
    startWorkflow: async (envelope: IngestionWorkflowEnvelope) => {
      started = envelope;
      await starter(envelope);
    },
    withAudit: <T>(operation: (audit: PostgreSqlInspectorAudit) => Promise<T>) =>
      withClient(environment, (client) => operation(new PostgreSqlInspectorAudit(client))),
  };
  worker = new RuntimeWorker(authenticator, {
    getSpace: () => {
      throw new Error("ingestion routes no space owner");
    },
    ingestion: ingestionPort(ports),
    ingestionDeletion: ingestionDeletionPort(ports),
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
const requestIdOf = (text: string | Buffer, key: string, targets = ["space-a"]) =>
  `ingestion:${sha(frame(["clockgrove-ingestion-request-v1", "principal-a", "world-a", sha(text), "timeline-a", "space-a", targets.join(","), key]))}`;
/** The documented artifact ID: the source's hash and its scope, nothing else. */
const artifactIdOf = (text: string | Buffer) =>
  `ingestion-source:${sha(text)}:${sha(frame(["clockgrove-ingestion-artifact-v3", "world-a", "timeline-a", "space-a", "conversation"])).slice(0, 32)}`;

const body = (text: string | Buffer, key: string, change: Record<string, unknown> = {}) => ({
  version: 1,
  ...SCOPE,
  targetSpaceIds: ["space-a"],
  privacyClass: "conversation",
  authorityMode: "participant-testimony",
  retention: "durable",
  refresh: "none",
  clientRequestKey: key,
  source: {
    mediaType: "text/plain",
    contentBase64: Buffer.from(text).toString("base64"),
  },
  ...change,
});

async function post(payload: unknown, credential = "session-a", traceparent?: string) {
  const response = await worker.fetch(
    new Request("http://local.test/v1/runtime/ingestion/requests", {
      method: "POST",
      headers: {
        ...(traceparent && { traceparent }),
        authorization: `Bearer ${credential}`,
        "content-type": "application/json",
      },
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
  `4 extracted ${SYSTEM} committed allow`,
  `5 chunked ${SYSTEM} committed allow`,
  `6 indexed ${SYSTEM} committed allow`,
  `7 coverage_verified ${SYSTEM} committed allow`,
  `8 available ${SYSTEM} committed allow`,
].join(",");

it("accepts a text source with 202 and carries it to available through attributed, allowed transitions", async () => {
  const id = requestIdOf("alpha source", "alpha");
  expect(await post(body("alpha source", "alpha"))).toEqual({
    status: 202,
    body: { requestId: id, state: "requested" },
  });
  expect(await row(id)).toBe(`available - - ${artifactIdOf("alpha source")}`);
  expect(await events(id)).toBe(AVAILABLE_EVENTS);
  expect(await receipts(id)).toBe("8");
  expect(await artifact(artifactIdOf("alpha source"))).toBe("1 aes-256-gcm-v1");
}, 60_000);

const fixture = (name: string) =>
  readFileSync(new URL(`fixtures/ingestion/${name}`, import.meta.url));
/** Chunk rows as the database owner reads them, in order. */
const chunkRows = async (id: string) =>
  JSON.parse(
    await truth(
      `SELECT coalesce(json_agg(json_build_object('ordinal', ordinal, 'artifactId', artifact_id, 'sourceSha256', source_sha256, 'extractor', extractor, 'version', extractor_version, 'page', page, 'start', byte_start, 'end', byte_end, 'content', content, 'sha256', content_sha256) ORDER BY ordinal), '[]') FROM clockgrove.ingestion_chunks WHERE request_id='${id}'`,
    ),
  ) as {
    ordinal: number;
    artifactId: string;
    sourceSha256: string;
    extractor: string;
    version: string;
    page: number | null;
    start: number;
    end: number;
    content: string;
    sha256: string;
  }[];
const chunkCount = (id: string) =>
  truth(`SELECT count(*) FROM clockgrove.ingestion_chunks WHERE request_id='${id}'`);

const indexCount = (id: string) =>
  truth(
    `SELECT count(*) FROM clockgrove.cognitive_search WHERE source_kind='source' AND source_id='${id}'`,
  );

it("chunks a Markdown source on paragraph boundaries: each chunk re-reads from the stored artifact at its byte range to its hash", async () => {
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const fixtureBytes = fixture("orchard.md");
  const markdown = Buffer.concat([bom, fixtureBytes]);
  const text = fixtureBytes.toString("utf8");
  const id = requestIdOf(markdown, "orchard-md");
  expect(
    await post(
      body(markdown, "orchard-md", {
        source: { mediaType: "text/markdown", contentBase64: markdown.toString("base64") },
      }),
    ),
  ).toEqual({ status: 202, body: { requestId: id, state: "requested" } });
  expect(await row(id)).toBe(`available - - ${artifactIdOf(markdown)}`);
  expect(await events(id)).toBe(AVAILABLE_EVENTS);
  const stored = (await readArtifact(id, artifactIdOf(markdown))).bytes;
  expect(sha(Buffer.from(stored))).toBe(sha(markdown));
  const chunks = await chunkRows(id);
  expect(await indexCount(id)).toBe("4");
  // The fixture's five short paragraphs (435 characters) pack into one chunk; its 2,780-character
  // paragraph is cut at a space into two; the last paragraph is the fourth.
  const longStart = text.indexOf("Row 1 of");
  const last = "The last paragraph records that the ledger closes at dusk.";
  expect(
    chunks.map((chunk) => [chunk.ordinal, chunk.page, chunk.extractor, chunk.version]),
  ).toEqual([
    [0, null, "clockgrove-utf8", "1"],
    [1, null, "clockgrove-utf8", "1"],
    [2, null, "clockgrove-utf8", "1"],
    [3, null, "clockgrove-utf8", "1"],
  ]);
  expect(chunks[0]?.content).toBe(text.slice(0, longStart - 2));
  expect(chunks[0]?.start).toBe(3);
  expect(chunks[1]?.start).toBe(3 + Buffer.byteLength(text.slice(0, longStart)));
  expect(`${chunks[1]?.content} ${chunks[2]?.content}`).toBe(
    text.slice(longStart, text.indexOf(last) - 2),
  );
  expect(chunks[3]?.content).toBe(last);
  expect(chunks[3]?.end).toBe(markdown.length - 1);
  for (const chunk of chunks) {
    expect([...chunk.content].length).toBeLessThanOrEqual(2_000);
    expect(chunk.artifactId).toBe(artifactIdOf(markdown));
    expect(chunk.sourceSha256).toBe(sha(markdown));
    // Re-reading the stored source at the chunk's range gives text with the chunk's hash.
    const range = Buffer.from(stored.subarray(chunk.start, chunk.end));
    expect(sha(range)).toBe(chunk.sha256);
    expect(range.toString("utf8")).toBe(chunk.content);
  }
}, 60_000);

it("chunks a PDF source by page through the pinned extractor: each chunk re-reads from that page's text at its byte range to its hash", async () => {
  const pdf = fixture("orchard.pdf");
  const id = requestIdOf(pdf, "pdf");
  expect(
    await post(
      body(pdf, "pdf", {
        source: { mediaType: "application/pdf", contentBase64: pdf.toString("base64") },
      }),
    ),
  ).toEqual({ status: 202, body: { requestId: id, state: "requested" } });
  expect(await row(id)).toBe(`available - - ${artifactIdOf(pdf)}`);
  expect(await events(id)).toBe(AVAILABLE_EVENTS);
  expect(
    await truth(
      `SELECT r.media_type||' '||a.media_type||' '||a.encryption FROM clockgrove.ingestion_requests r JOIN clockgrove.artifact_references a ON a.artifact_id=r.artifact_id WHERE r.request_id='${id}'`,
    ),
  ).toBe("application/pdf application/pdf aes-256-gcm-v1");
  const chunks = await chunkRows(id);
  expect(await indexCount(id)).toBe("2");
  expect(
    chunks.map((chunk) => [chunk.page, chunk.extractor, chunk.version, chunk.start, chunk.content]),
  ).toEqual([
    [
      1,
      "unpdf",
      "2.2.3",
      0,
      "The orchard keeper walks the north rows at dawn.\nFrost settles on the low branches first.",
    ],
    [
      2,
      "unpdf",
      "2.2.3",
      0,
      "Bees return to the hives when the bell rings twice.\nThe cellar holds forty crates of winter apples.",
    ],
  ]);
  // Re-reading: the stored artifact's page, extracted by the recorded version, at the chunk's range.
  const pages = await unpdfExtractor.pages((await readArtifact(id, artifactIdOf(pdf))).bytes);
  for (const chunk of chunks) {
    expect(chunk.sourceSha256).toBe(sha(pdf));
    const range = Buffer.from(pages[(chunk.page as number) - 1] as string).subarray(
      chunk.start,
      chunk.end,
    );
    expect(sha(range)).toBe(chunk.sha256);
  }
}, 60_000);

const audioBody = (bytes: Buffer, key: string, mediaType = "audio/ogg") =>
  body(bytes, key, {
    source: { mediaType, contentBase64: bytes.toString("base64") },
  });

it("records one scripted transcript, resumes chunking from it, and retrieves testimony without promoting the claim", async () => {
  const audio = fixture("memo.ogg");
  const id = requestIdOf(audio, "audio-testimony");
  const transcript = {
    model: "scripted-transcription",
    version: "1",
    words: [
      { text: "the mayor is dead", startMs: 100, endMs: 1800 },
      { text: "The orchard is quiet.", startMs: 30000, endMs: 31500 },
      { text: "a".repeat(2000), startMs: 32000, endMs: 32500 },
      { text: "Listen.", startMs: 33000, endMs: 33500 },
    ],
  };
  const transcriber = new ScriptedTranscriber([transcript]);
  const canon = () =>
    truth(`SELECT (SELECT count(*) FROM clockgrove.events)||' '||
    (SELECT count(*) FROM clockgrove.actor_beliefs)||' '||
    (SELECT count(*) FROM clockgrove.graph_nodes)||' '||(SELECT count(*) FROM clockgrove.graph_edges)`);
  const before = await canon();
  try {
    starter = async () => undefined;
    expect((await post(audioBody(audio, "audio-testimony"))).status).toBe(202);
    const envelope = started!;
    // A killed Workflow has no reusable step history; only PostgreSQL's committed transcript remains.
    const killed = killedAfter("extracted");
    await expect(
      run(envelope, (ports) => killed({ ...ports, transcription: transcriber })),
    ).rejects.toThrow("crash");
    expect(transcriber.calls).toHaveLength(1);
    expect(await run(envelope, (ports) => ({ ...ports, transcription: transcriber }))).toBe(
      "available",
    );
    expect(await run(envelope, (ports) => ({ ...ports, transcription: transcriber }))).toBe(
      "available",
    );
    expect(transcriber.calls).toHaveLength(1);
    const chunks = await chunkRows(id);
    expect(chunks.map((chunk) => chunk.content)).toEqual(transcript.words.map((word) => word.text));
    const storedTranscript = transcript.words.map((word) => word.text).join(" ");
    for (const chunk of chunks) {
      expect(chunk.sourceSha256).toBe(sha(audio));
      expect([chunk.extractor, chunk.version]).toEqual(["scripted-transcription", "1"]);
      expect(sha(Buffer.from(storedTranscript).subarray(chunk.start, chunk.end))).toBe(
        chunk.sha256,
      );
    }
    expect(
      await truth(`SELECT string_agg(start_ms||':'||end_ms||':'||authority_mode, ',' ORDER BY ordinal)
      FROM clockgrove.ingestion_chunks WHERE request_id='${id}'`),
    ).toBe(
      "100:1800:participant-testimony,30000:31500:participant-testimony,32000:32500:participant-testimony,33000:33500:participant-testimony",
    );
    const result = await withClient(cluster.fixture.environment, (client) =>
      withClientTransaction(
        client,
        {
          authorization: {
            tenantId: decodeOpaqueId("tenant-a", "TenantId"),
            principalId: decodeOpaqueId("principal-a", "PrincipalId"),
            privacyCeiling: { version: 1, allowedCategories: ["conversation"] },
          },
        },
        () =>
          client.query(
            "SELECT * FROM clockgrove.source_search_candidates($1,$2,$3,$4,$5) WHERE request_id=$6",
            ["tenant-a", "world-a", "timeline-a", "space-a", "mayor", id],
          ),
      ),
    );
    expect(result.rows).toMatchObject([
      { ordinal: 0, content: "the mayor is dead", content_sha256: sha("the mayor is dead") },
    ]);
    expect(await canon()).toBe(before);
  } finally {
    starter = realRun;
  }
}, 60_000);

it("uses the official gateway transcription SDK for AAC with word timing and the decision credential", async () => {
  const audio = fixture("memo.m4a");
  let calls = 0;
  let user: unknown;
  const signing = "transcription-verification".repeat(2);
  // The runtime's composition: the submitting principal's safety identifier rides each request.
  const transcriber = principalTranscription(
    new AiSdkTranscriptionAdapter(
      (reference) => (reference === "VERCEL_AI_GATEWAY_API_KEY" ? "test-gateway-key" : undefined),
      async (url, options) => {
        calls += 1;
        expect(String(url)).toBe("https://ai-gateway.vercel.sh/v4/ai/transcription-model");
        const headers = new Headers(options?.headers);
        expect(headers.get("authorization")).toBe("Bearer test-gateway-key");
        expect(headers.get("ai-model-id")).toBe("elevenlabs/scribe-v2");
        const payload = JSON.parse(String(options?.body));
        expect(payload.mediaType).toBe("audio/mp4");
        expect(payload.audio).toBe(audio.toString("base64"));
        expect(payload.providerOptions.elevenlabs).toEqual({
          timestampsGranularity: "word",
          diarize: false,
          tagAudioEvents: false,
        });
        user = payload.providerOptions.gateway?.user;
        return Response.json({
          text: "the mayor is dead",
          words: [
            { text: "the", startSecond: 0.1, endSecond: 0.2 },
            { text: "mayor", startSecond: 0.2, endSecond: 0.6 },
            { text: "is", startSecond: 0.6, endSecond: 0.8 },
            { text: "dead", startSecond: 0.8, endSecond: 1.5 },
          ],
        });
      },
    ),
    signing,
  );
  try {
    starter = (envelope) => run(envelope, (ports) => ({ ...ports, transcription: transcriber }));
    expect((await post(audioBody(audio, "aac-sdk", "audio/mp4"))).status).toBe(202);
    const id = requestIdOf(audio, "aac-sdk");
    expect((await row(id)).split(" ")[0]).toBe("available");
    expect(
      (await chunkRows(id)).map((chunk) => [
        chunk.extractor,
        chunk.version,
        chunk.content,
        chunk.sha256,
      ]),
    ).toEqual([
      [
        "elevenlabs/scribe-v2",
        "ai-7.0.187/gateway-4.0.160",
        "the mayor is dead",
        sha("the mayor is dead"),
      ],
    ]);
    expect(
      await truth(
        `SELECT start_ms||':'||end_ms FROM clockgrove.ingestion_chunks WHERE request_id='${id}'`,
      ),
    ).toBe("100:1500");
    expect(calls).toBe(1);
    const [tenantId, principalId] = (
      await truth(
        `SELECT tenant_id||' '||principal_id FROM clockgrove.ingestion_requests WHERE request_id='${id}'`,
      )
    ).split(" ");
    expect(user).toBe(
      createHmac("sha256", signing)
        .update(JSON.stringify(["clockgrove/model-safety-identifier/v1", tenantId, principalId]))
        .digest("hex")
        .slice(0, 32),
    );
    expect((await remove(id)).status).toBe(202);
    expect(
      await truth(
        `SELECT transcript IS NULL FROM clockgrove.ingestion_requests WHERE request_id='${id}'`,
      ),
    ).toBe("t");
    expect(await chunkCount(id)).toBe("0");
    expect(
      await truth(
        `SELECT count(*) FROM clockgrove.command_receipts WHERE command_id LIKE 'trusted:ingestion:${id}:%' AND position(convert_to('the mayor is dead', 'UTF8') IN command_bytes) > 0`,
      ),
    ).toBe("0");
  } finally {
    starter = realRun;
  }
}, 60_000);

it("exhausts transcription retries with a typed failure, keeps the audio, and completes a later request using it", async () => {
  const audio = fixture("memo.ogg");
  const transcriber = new ScriptedTranscriber([
    "unavailable",
    "unavailable",
    "unavailable",
    "unavailable",
    {
      model: "scripted-transcription",
      version: "1",
      words: [{ text: "Later transcript.", startMs: 0, endMs: 1000 }],
    },
  ]);
  try {
    starter = (envelope) => run(envelope, (ports) => ({ ...ports, transcription: transcriber }));
    expect((await post(audioBody(audio, "audio-unavailable"))).status).toBe(202);
    const id = requestIdOf(audio, "audio-unavailable");
    expect(transcriber.calls).toHaveLength(4);
    expect(await row(id)).toBe(`failed extract - ${artifactIdOf(audio)}`);
    expect(
      await truth(
        `SELECT failure_reason FROM clockgrove.ingestion_requests WHERE request_id='${id}'`,
      ),
    ).toBe("transcription_unavailable");
    expect(
      await truth(
        `SELECT reason FROM clockgrove.ingestion_events WHERE request_id='${id}' AND to_state='failed'`,
      ),
    ).toBe("transcription_unavailable");
    expect(sha(Buffer.from((await readArtifact(id, artifactIdOf(audio))).bytes))).toBe(sha(audio));
    expect((await post(audioBody(audio, "audio-later"))).status).toBe(202);
    expect(await row(requestIdOf(audio, "audio-later"))).toBe(
      `available - - ${artifactIdOf(audio)}`,
    );
    expect(await artifact(artifactIdOf(audio))).toBe("1 aes-256-gcm-v1");
    expect(transcriber.calls).toHaveLength(5);
  } finally {
    starter = realRun;
  }
}, 60_000);

it("bounds the local scripted transcript to a short memo's playback time", async () => {
  const audio = fixture("short.ogg");
  expect((await post(audioBody(audio, "short-playback"))).status).toBe(202);
  const id = requestIdOf(audio, "short-playback");
  expect(
    await truth(
      `SELECT start_ms||':'||end_ms FROM clockgrove.ingestion_chunks WHERE request_id='${id}'`,
    ),
  ).toBe("0:250");
}, 60_000);

it("rejects provider timestamps beyond the immutable AAC source before extraction commits", async () => {
  const transcriber = new ScriptedTranscriber([
    {
      model: "scripted-transcription",
      version: "1",
      words: [{ text: "impossible", startMs: 0, endMs: 2010 }],
    },
  ]);
  starter = (envelope) => run(envelope, (ports) => ({ ...ports, transcription: transcriber }));
  try {
    const audio = fixture("memo.m4a");
    await post(audioBody(audio, "impossible-time", "audio/mp4"));
    expect(
      await truth(
        `SELECT state FROM clockgrove.ingestion_requests WHERE request_id = '${requestIdOf(audio, "impossible-time")}'`,
      ),
    ).toBe("failed");
  } finally {
    starter = realRun;
  }
}, 60_000);

it("refuses actual audio over ten minutes and malformed audio before storing or transcribing", async () => {
  const before = await rows();
  expect(await post(audioBody(fixture("too-long.ogg"), "too-long"))).toEqual({
    status: 413,
    body: { error: "audio_too_long" },
  });
  expect(await post(audioBody(Buffer.from("not audio"), "invalid-audio"))).toEqual({
    status: 415,
    body: { error: "unsupported_media_type" },
  });
  expect(
    await post(audioBody(fixture("multiple-tracks.m4a"), "multiple-tracks", "audio/mp4")),
  ).toEqual({
    status: 415,
    body: { error: "unsupported_media_type" },
  });
  expect(await post(audioBody(fixture("two-audio-tracks.ogg"), "two-opus-tracks"))).toEqual({
    status: 415,
    body: { error: "unsupported_media_type" },
  });
  expect(
    await post(audioBody(Buffer.concat([fixture("memo.ogg"), fixture("too-long.ogg")]), "chained")),
  ).toEqual({ status: 415, body: { error: "unsupported_media_type" } });
  const twice = Buffer.concat([fixture("memo.ogg"), fixture("short.ogg")]);
  expect(await post(audioBody(twice, "chained-short"))).toEqual({
    status: 415,
    body: { error: "unsupported_media_type" },
  });
  // A transport can consume the entire upload while the container parser still reports an open stream.
  const metadata = await parseBuffer(fixture("short.ogg"), "audio/ogg", { duration: true });
  expect(() =>
    voiceMemoDuration("audio/ogg", {
      ...metadata,
      quality: {
        warnings: [
          { message: "End-of-stream reached before reaching last page in Ogg stream serial=1" },
        ],
      },
    }),
  ).toThrow("incomplete Ogg stream");
  expect(await rows()).toBe(before);
}, 60_000);

it("ranks the exact authorized PDF chunk under its source scope", async () => {
  const pdf = fixture("orchard.pdf");
  const id = requestIdOf(pdf, "pdf");
  const chunks = await chunkRows(id);
  const results = await withClient(cluster.fixture.environment, (client) =>
    withClientTransaction(
      client,
      {
        authorization: {
          tenantId: decodeOpaqueId("tenant-a", "TenantId"),
          principalId: decodeOpaqueId("principal-a", "PrincipalId"),
          privacyCeiling: { version: 1, allowedCategories: ["conversation"] },
        },
      },
      () =>
        client.query(
          "SELECT * FROM clockgrove.source_search_candidates($1, $2, $3, $4, $5) WHERE request_id = $6",
          ["tenant-a", "world-a", "timeline-a", "space-a", "frost", id],
        ),
    ),
  );
  expect(results.rows).toMatchObject([
    {
      request_id: id,
      ordinal: 0,
      index_version: 1,
      content: chunks[0]?.content,
      content_sha256: chunks[0]?.sha256,
    },
  ]);
  expect((results.rows[0] as { rank: number }).rank).toBeGreaterThan(0);
}, 60_000);

it("publishes world targets only across admitted spaces and searches within membership and privacy", async () => {
  const text = "World reference mentions the hall.";
  const worldBody = (key: string) => body(text, key, { targetWorld: true, targetSpaceIds: [] });
  const idFor = (key: string) =>
    `ingestion:${sha(frame(["clockgrove-ingestion-request-v1", "principal-a", "world-a", sha(text), "timeline-a", "space-a", "", key, "world"]))}`;
  for (const change of [
    { targetWorld: true },
    { targetWorld: "true", targetSpaceIds: [] },
    { targetSpaceIds: [] },
  ])
    expect(await post(body(text, "invalid-world", change))).toEqual({
      status: 400,
      body: { error: "invalid_ingestion_request" },
    });
  await truth(`INSERT INTO clockgrove.timeline_partitions
    (tenant_id, world_id, timeline_id, partition_id, space_id)
    VALUES ('tenant-a', 'world-a', 'timeline-a', 'partition-world-target', 'space-world-target')`);
  try {
    expect((await post(worldBody("world-denied"))).status).toBe(202);
    expect(await row(idFor("world-denied"))).toBe("rejected - target_scope_not_readable -");
    await truth(`INSERT INTO clockgrove.world_memberships
      (tenant_id, world_id, timeline_id, space_id, principal_id, membership_id, persona_id,
       roles, grants, privacy_ceiling, committed_at)
      SELECT tenant_id, world_id, timeline_id, 'space-world-target', principal_id,
        'membership-world-target', persona_id, roles, grants, privacy_ceiling, committed_at
      FROM clockgrove.world_memberships
      WHERE tenant_id='tenant-a' AND principal_id='principal-a' AND space_id='space-a'`);
    const id = idFor("world-reference");
    expect(await post(worldBody("world-reference"))).toEqual({
      status: 202,
      body: { requestId: id, state: "requested" },
    });
    expect(await row(id)).toBe(`available - - ${artifactIdOf(text)}`);
    expect(
      await truth(`SELECT q.target_world::text || ' ' || cardinality(q.target_space_ids)
      || ' ' || i.target_world::text || ' ' || cardinality(i.target_space_ids)
      FROM clockgrove.ingestion_requests q JOIN clockgrove.cognitive_search i
        ON i.tenant_id=q.tenant_id AND i.source_id=q.request_id WHERE q.request_id='${id}'`),
    ).toBe("true 0 true 0");
    const search = (
      tenant: string,
      world: string,
      timeline: string,
      space: string | null,
      allowed: readonly ("conversation" | "public_scene")[],
    ) =>
      withClient(cluster.fixture.environment, (client) =>
        withClientTransaction(
          client,
          {
            authorization: {
              tenantId: decodeOpaqueId(tenant, "TenantId"),
              principalId: decodeOpaqueId("principal-a", "PrincipalId"),
              privacyCeiling: { version: 1, allowedCategories: allowed },
            },
          },
          () =>
            client.query(
              "SELECT request_id, ordinal, index_version, content, content_sha256 FROM clockgrove.source_search_candidates($1,$2,$3,$4,$5) WHERE request_id=$6",
              [tenant, world, timeline, space, "hall", id],
            ),
        ),
      );
    for (const space of ["space-a", "space-world-target"])
      expect(
        (await search("tenant-a", "world-a", "timeline-a", space, ["conversation"])).rows,
      ).toEqual([
        { request_id: id, ordinal: 0, index_version: 1, content: text, content_sha256: sha(text) },
      ]);
    await truth(`INSERT INTO clockgrove.conversation_participants
      (tenant_id, session_id, principal_id, persona_id)
      VALUES ('tenant-a', 'world-source-turn', 'principal-a', 'persona-a');
      INSERT INTO clockgrove.conversation_sessions (tenant_id, session_id, world_id, timeline_id,
        partition_id, space_id, actor_id, voice_mode)
      VALUES ('tenant-a', 'world-source-turn', 'world-a', 'timeline-a', 'partition-a', 'space-a',
        'actor-a', 'cognitive')`);
    const retrieve = (
      allowed: readonly ("conversation" | "public_scene")[],
      scopes: readonly ("actor" | "world")[],
    ) =>
      withClient(cluster.fixture.environment, (client) =>
        withClientTransaction(
          client,
          {
            authorization: {
              tenantId: decodeOpaqueId("tenant-a", "TenantId"),
              principalId: decodeOpaqueId("principal-a", "PrincipalId"),
              privacyCeiling: { version: 1, allowedCategories: allowed },
            },
          },
          () =>
            new PostgreSqlActorDocuments(client).retrieve(
              "tenant-a",
              "world-source-turn",
              "hall",
              (candidates) => candidates.filter((candidate) => candidate.withheldBy === undefined),
              { actorId: "actor-a", withhold: [], retrievalScopes: scopes },
            ),
        ),
      );
    const narrowed = await retrieve(["conversation"], ["actor"]);
    expect(narrowed).not.toBe("unavailable");
    if (narrowed === "unavailable") throw new Error("source retrieval failed");
    expect(
      narrowed.candidates.map((candidate) => [
        candidate.sourceId,
        candidate.scope,
        candidate.withheldBy,
      ]),
    ).toEqual([]);
    expect([...narrowed.texts]).toEqual([]);
    const admitted = await retrieve(["conversation"], ["actor", "world"]);
    expect(admitted).not.toBe("unavailable");
    if (admitted === "unavailable") throw new Error("source retrieval failed");
    expect(
      admitted.candidates.map((candidate) => [
        candidate.sourceId,
        candidate.scope,
        candidate.chunkOrdinal,
      ]),
    ).toEqual([[id, "world", 0]]);
    expect([...admitted.texts.values()]).toEqual([text]);
    const secondSource = await post(
      body("Another hall reference.", "cursor-second", {
        targetWorld: true,
        targetSpaceIds: [],
      }),
    );
    expect(secondSource.status).toBe(202);
    const page = (
      cursor?: string,
      allowed: readonly ("conversation" | "public_scene")[] = ["conversation"],
    ) =>
      withClient(cluster.fixture.environment, (client) =>
        withClientTransaction(
          client,
          {
            authorization: {
              tenantId: decodeOpaqueId("tenant-a", "TenantId"),
              principalId: decodeOpaqueId("principal-a", "PrincipalId"),
              privacyCeiling: { version: 1, allowedCategories: allowed },
            },
          },
          () =>
            new PostgreSqlActorDocuments(client).retrievePage(
              "tenant-a",
              "world-source-turn",
              "hall",
              (candidates) => candidates,
              {
                limit: 1,
                signingKey: new Uint8Array(32).fill(7),
                ...(cursor === undefined ? {} : { cursor }),
              },
              { actorId: "actor-a", withhold: [], retrievalScopes: ["world"] },
            ),
        ),
      );
    await truth(`WITH revision AS (
      INSERT INTO clockgrove.cognitive_events
      SELECT (jsonb_populate_record(NULL::clockgrove.cognitive_events, to_jsonb(e) ||
        jsonb_build_object('event_id','cursor-relationship','actor_sequence',5,
          'payload', e.payload || jsonb_build_object('relationshipId','cursor-relationship',
            'toActorId','dish-a','type','familiarity')))).*
      FROM clockgrove.cognitive_events e WHERE event_id='relationship-revision:' || repeat('a',64)
      RETURNING *
    ) INSERT INTO clockgrove.actor_relationships
      (tenant_id,world_id,timeline_id,actor_id,relationship_id,to_actor_id,relationship_type,
       revision,revision_event_id,magnitude,payload,principal_id)
      SELECT tenant_id,world_id,timeline_id,actor_id,'cursor-relationship','dish-a','familiarity',
        1,event_id,2500,payload,principal_id FROM revision`);
    const rankedPage = (cursor?: string, privateAccess = true) =>
      withClient(cluster.fixture.environment, (client) =>
        withClientTransaction(
          client,
          {
            authorization: {
              tenantId: decodeOpaqueId("tenant-a", "TenantId"),
              principalId: decodeOpaqueId("principal-a", "PrincipalId"),
              privacyCeiling: {
                version: 1,
                allowedCategories: privateAccess
                  ? ["conversation", "private_cognition"]
                  : ["conversation"],
              },
            },
          },
          () =>
            new PostgreSqlActorDocuments(client).retrievePage(
              "tenant-a",
              "world-source-turn",
              "dish hall",
              (candidates) => candidates,
              {
                limit: 1,
                signingKey: new Uint8Array(32).fill(7),
                ...(cursor === undefined ? {} : { cursor }),
              },
              { actorId: "actor-a", withhold: [], retrievalScopes: ["actor", "world"] },
            ),
        ),
      );
    const privilegedPage = await rankedPage();
    if (privilegedPage === "unavailable" || privilegedPage.nextCursor === undefined)
      throw new Error("expected relationship-ranked cursor");
    expect(privilegedPage.candidates[0]?.relationship).toBe(2500);
    expect(await rankedPage(privilegedPage.nextCursor, false)).toBe("unavailable");
    expect(await rankedPage(privilegedPage.nextCursor)).not.toBe("unavailable");
    await truth(`UPDATE clockgrove.world_memberships SET revoked_at=statement_timestamp()
      WHERE tenant_id='tenant-a' AND principal_id='principal-a' AND world_id='world-a'`);
    try {
      expect(await rankedPage(privilegedPage.nextCursor)).toBe("unavailable");
    } finally {
      await truth(`UPDATE clockgrove.world_memberships SET revoked_at=NULL
        WHERE tenant_id='tenant-a' AND principal_id='principal-a' AND world_id='world-a'`);
    }
    await truth(`WITH events AS (
      INSERT INTO clockgrove.cognitive_events
      SELECT (jsonb_populate_record(NULL::clockgrove.cognitive_events, to_jsonb(e) ||
        jsonb_build_object('event_id','cursor-large-' || n,'actor_sequence',100+n))).*
      FROM clockgrove.cognitive_events e CROSS JOIN generate_series(1,20) n
      WHERE e.event_id='belief-revision:' || repeat('a',64) RETURNING *
    ) INSERT INTO clockgrove.cognitive_search
      (tenant_id,world_id,timeline_id,actor_id,event_id,actor_sequence,source_kind,source_id,
       revision,epistemic,content,byte_length,source_hash,principal_id)
      SELECT tenant_id,world_id,timeline_id,actor_id,event_id,actor_sequence,'episode',
        repeat(chr(34),1020) || lpad(actor_sequence::text,4,'0'),1,'direct','dish hall',9,
        encode(sha256(convert_to('dish hall','UTF8')),'hex'),principal_id FROM events`);
    const largePage = await rankedPage();
    if (largePage === "unavailable" || largePage.nextCursor === undefined)
      throw new Error("expected large retrieval cursor");
    expect(largePage.nextCursor.length).toBeGreaterThan(65536);
    const largeNext = await rankedPage(largePage.nextCursor);
    if (largeNext === "unavailable") throw new Error("expected large cursor continuation");
    expect(largeNext.candidates.map((candidate) => candidate.sourceId)).toEqual([
      '"'.repeat(1020) + "0102",
    ]);
    const firstPage = await page();
    if (firstPage === "unavailable" || firstPage.nextCursor === undefined)
      throw new Error("expected retrieval cursor");
    expect(firstPage.candidates).toHaveLength(1);
    const next = await page(firstPage.nextCursor);
    if (next === "unavailable") throw new Error("expected second retrieval page");
    expect(next.candidates).toHaveLength(1);
    expect(next.candidates[0]?.sourceId).not.toBe(firstPage.candidates[0]?.sourceId);
    expect((await post(body("Unrelated orchard reference.", "cursor-unrelated"))).status).toBe(202);
    expect(await page(firstPage.nextCursor)).toEqual(next);
    expect(await page(firstPage.nextCursor, ["public_scene"])).toEqual({
      candidates: [],
      texts: new Map(),
      indexVersion: 1,
    });
    expect((await remove(next.candidates[0]!.sourceId)).status).toBe(202);
    expect(await page(firstPage.nextCursor)).toEqual({
      candidates: [],
      texts: new Map(),
      indexVersion: 1,
    });
    expect(await page(firstPage.nextCursor.slice(0, -4) + "aaaa")).toBe("unavailable");
    const broadened = await retrieve(["public_scene"], ["actor", "world"]);
    expect(broadened).toEqual({ candidates: [], texts: new Map() });
    expect(
      (await search("tenant-a", "world-a", "timeline-a", null, ["conversation"])).rows,
    ).toEqual([]);
    for (const [tenant, world, timeline, space, classes] of [
      ["tenant-a", "world-a", "timeline-a", "space-world-target", ["public_scene"]],
      ["tenant-a", "world-a", "timeline-a", "unknown-space", ["conversation"]],
      ["tenant-a", "world-b", "timeline-a", "space-a", ["conversation"]],
      ["tenant-a", "world-a", "timeline-b", "space-a", ["conversation"]],
      ["tenant-b", "world-a", "timeline-a", "space-a", ["conversation"]],
    ] as const)
      expect((await search(tenant, world, timeline, space, classes)).rows).toEqual([]);
    await truth(`UPDATE clockgrove.world_memberships
      SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene"]}'
      WHERE tenant_id='tenant-a' AND principal_id='principal-a' AND space_id='space-world-target'`);
    expect(
      (await search("tenant-a", "world-a", "timeline-a", "space-world-target", ["conversation"]))
        .rows,
    ).toEqual([]);
    expect((await post(worldBody("world-class-denied"))).status).toBe(202);
    expect(await row(idFor("world-class-denied"))).toBe("rejected - target_scope_not_readable -");
    await truth(`UPDATE clockgrove.world_memberships
      SET privacy_ceiling='{"version":1,"allowedCategories":["conversation"]}'
      WHERE tenant_id='tenant-a' AND principal_id='principal-a' AND space_id='space-world-target'`);
    await truth(`UPDATE clockgrove.world_memberships SET revoked_at=statement_timestamp()
      WHERE tenant_id='tenant-a' AND principal_id='principal-a' AND space_id='space-world-target'`);
    expect(
      (await search("tenant-a", "world-a", "timeline-a", "space-world-target", ["conversation"]))
        .rows,
    ).toEqual([]);
  } finally {
    await truth(`DELETE FROM clockgrove.world_memberships WHERE membership_id='membership-world-target';
      DELETE FROM clockgrove.timeline_partitions WHERE partition_id='partition-world-target'`);
  }
}, 60_000);

it("ends a source whose chunks cover less than the policy's floor failed with reason coverage, keeping no chunk", async () => {
  // Paragraphs holding U+0000, which PostgreSQL text cannot store, are not chunked: 3 of 4 here.
  const text = "kept paragraph\n\nlost\u0000one\n\nlost\u0000two\n\nlost\u0000three\n";
  const id = requestIdOf(text, "coverage");
  expect((await post(body(text, "coverage"))).status).toBe(202);
  expect(await row(id)).toBe(`failed coverage - ${artifactIdOf(text)}`);
  expect(
    await truth(
      `SELECT failure_reason||' '||extractable_characters FROM clockgrove.ingestion_requests WHERE request_id='${id}'`,
    ),
  ).toBe("coverage 39");
  expect(await events(id)).toBe(
    [...AVAILABLE_EVENTS.split(",").slice(0, 6), `7 failed ${SYSTEM} committed allow`].join(","),
  );
  expect(
    await truth(
      `SELECT step||' '||reason FROM clockgrove.ingestion_events WHERE request_id='${id}' AND to_state='failed'`,
    ),
  ).toBe("coverage coverage");
  expect(await chunkCount(id)).toBe("0");
  expect(await indexCount(id)).toBe("0");
  // Repeating the body reads the outcome.
  expect((await post(body(text, "coverage"))).body).toEqual({
    requestId: id,
    state: "failed",
    failedStep: "coverage",
    failureReason: "coverage",
  });
}, 60_000);

it("records a second request for the same bytes and scope over one artifact, answers an exact repeat, and refuses a changed body", async () => {
  // Over the 128 KiB inline limit, so the sealed source spills to the bucket: a reuse that sealed it
  // again would leave a second object there.
  const beta = `beta ${"b".repeat(200 * 1024)}`;
  const objects = bucket.objects.size;
  const first = requestIdOf(beta, "beta-1");
  const second = requestIdOf(beta, "beta-2");
  expect((await post(body(beta, "beta-1"))).body).toEqual({
    requestId: first,
    state: "requested",
  });
  expect(bucket.objects.size).toBe(objects + 1);
  expect((await post(body(beta, "beta-2"))).body).toEqual({
    requestId: second,
    state: "requested",
  });
  expect([await row(first), await row(second)]).toEqual([
    `available - - ${artifactIdOf(beta)}`,
    `available - - ${artifactIdOf(beta)}`,
  ]);
  expect(await artifact(artifactIdOf(beta))).toBe("1 aes-256-gcm-v1");
  const before = await rows();
  expect(await post(body(beta, "beta-1"))).toEqual({
    status: 202,
    body: { requestId: first, state: "available" },
  });
  expect(await post(body(beta, "beta-1", { authorityMode: "unverified-artifact" }))).toEqual({
    status: 409,
    body: { error: "ingestion_request_conflict" },
  });
  expect(await rows()).toBe(before);
  // Another declared media type and retention over the same bytes and scope reuse the artifact too:
  // they stay on the request.
  const markdown = requestIdOf(beta, "beta-3");
  await post(
    body(beta, "beta-3", {
      retention: "ephemeral",
      source: { mediaType: "text/markdown", contentBase64: Buffer.from(beta).toString("base64") },
    }),
  );
  expect(await row(markdown)).toBe(`available - - ${artifactIdOf(beta)}`);
  expect(
    await truth(
      `SELECT string_agg(media_type||' '||retention, ',' ORDER BY client_request_key) FROM clockgrove.ingestion_requests WHERE request_id IN ('${first}','${markdown}')`,
    ),
  ).toBe("text/plain durable,text/markdown ephemeral");
  expect(
    await truth(
      `SELECT count(*)||' '||min(media_type)||' '||min(retention_class) FROM clockgrove.artifact_references WHERE artifact_id='${artifactIdOf(beta)}'`,
    ),
  ).toBe("1 text/plain durable");
  // Three requests, one stored object.
  expect(bucket.objects.size).toBe(objects + 1);
}, 60_000);

it("refuses an unsupported media type with 415 and an oversized source with 413, writing nothing", async () => {
  const before = await rows();
  const png = body("x", "png", {
    source: { mediaType: "image/png", contentBase64: "iVBORw0KGgo=" },
  });
  expect(await post(png)).toEqual({
    status: 415,
    body: { error: "unsupported_media_type" },
  });
  // A declared type whose bytes are not of it: a PDF without its `%PDF-` signature, a text that is
  // not UTF-8.
  const fakePdf = body("not a pdf", "fake-pdf", {
    source: {
      mediaType: "application/pdf",
      contentBase64: Buffer.from("not a pdf").toString("base64"),
    },
  });
  expect(await post(fakePdf)).toEqual({ status: 415, body: { error: "unsupported_media_type" } });
  const badText = body(Buffer.from([0x61, 0xff, 0xfe]), "bad-text");
  expect(await post(badText)).toEqual({ status: 415, body: { error: "unsupported_media_type" } });
  expect(await post(body(Buffer.alloc(20 * 1024 * 1024 + 1, 0x61), "huge"))).toEqual({
    status: 413,
    body: { error: "source_too_large" },
  });
  // A body over the bound, from a caller with a valid session, is read no further than the bound and
  // refused before it is parsed or the grant is checked: nothing reads it whole first.
  const chunk = new Uint8Array(1024 * 1024).fill(0x61);
  let pulled = 0;
  const padded = await worker.fetch(
    new Request("http://local.test/v1/runtime/ingestion/requests", {
      method: "POST",
      headers: { authorization: "Bearer session-a", "content-type": "application/json" },
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += chunk.byteLength;
          controller.enqueue(chunk);
          if (pulled > 2 * INGESTION_MAX_REQUEST_BYTES) controller.close();
        },
      }),
      duplex: "half",
    } as RequestInit),
  );
  expect({ status: padded.status, body: await padded.json() }).toEqual({
    status: 413,
    body: { error: "source_too_large" },
  });
  expect(pulled).toBeLessThanOrEqual(INGESTION_MAX_REQUEST_BYTES + 2 * chunk.byteLength);
  expect(await post(body("x", "public", { privacyClass: "public_scene" }))).toEqual({
    status: 400,
    body: { error: "invalid_ingestion_request" },
  });
  // A body that is not UTF-8, from a caller with a valid session, is malformed: 400, not 500.
  const notUtf8 = await worker.fetch(
    new Request("http://local.test/v1/runtime/ingestion/requests", {
      method: "POST",
      headers: { authorization: "Bearer session-a", "content-type": "application/json" },
      body: new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]),
    }),
  );
  expect({ status: notUtf8.status, body: await notUtf8.json() }).toEqual({
    status: 400,
    body: { error: "invalid_ingestion_request" },
  });
  expect(await rows()).toBe(before);
}, 60_000);

it("stores a source of exactly 20 MiB", async () => {
  // Whitespace fills the stored artifact to the request limit while keeping the chunk proof small.
  const limit = Buffer.alloc(20 * 1024 * 1024, 0x20);
  limit.write("One paragraph at the source size limit.");
  const id = requestIdOf(limit, "limit");
  expect((await post(body(limit, "limit"))).body).toEqual({
    requestId: id,
    state: "requested",
  });
  expect(await row(id)).toBe(`available - - ${artifactIdOf(limit)}`);
  expect(await artifact(artifactIdOf(limit))).toBe("1 aes-256-gcm-v1");
}, 120_000);

it("rejects with typed reasons and refuses a principal without the ingest grant", async () => {
  // The policy step judges the requester's live membership: a grant withdrawn after the request
  // rejects it.
  const grants = (change: string) =>
    truth(
      `UPDATE clockgrove.world_memberships SET grants=${change} WHERE tenant_id='tenant-a' AND principal_id='principal-a'`,
    );
  starter = async () => undefined;
  const withdrawn = requestIdOf("gamma grant", "grant");
  await post(body("gamma grant", "grant"));
  await grants("array_remove(grants,'runtime:world-ingest')");
  try {
    expect(await run(started!)).toBe("rejected");
  } finally {
    await grants("array_append(grants,'runtime:world-ingest')");
    starter = realRun;
  }
  expect(await row(withdrawn)).toBe("rejected - ingest_grant_not_held -");
  const cases = [
    ["class", { privacyClass: "operator_evidence" }, ["space-a"], "privacy_class_not_granted"],
    // Each operator mode the contract names is one the database refuses a participant.
    ...OPERATOR_AUTHORITY_MODES.map(
      (mode) => [mode, { authorityMode: mode }, ["space-a"], "authority_mode_not_granted"] as const,
    ),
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
      body: { requestId: id, state: "requested" },
    });
    expect(await row(id)).toBe(`rejected - ${reason} -`);
    expect(await events(id)).toBe(
      `1 requested principal-a committed allow,2 rejected ${SYSTEM} committed allow`,
    );
    // A repeat of the same body reads the request's end, with its typed reason.
    expect(await post(body(`gamma ${key}`, key, change))).toEqual({
      status: 202,
      body: { requestId: id, state: "rejected", rejectionReason: reason },
    });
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
  // A scope the caller holds no live `runtime:world-ingest` membership in (another tenant, an
  // unknown space, or its own space once the grant is withdrawn) is refused before anything is
  // written: there is no request to reject. The class, authority mode and target scopes above
  // exceed a grant the caller holds, so those requests are recorded and rejected with a reason.
  const refused = { status: 403, body: { error: "authorization_refused" } };
  const audited = () =>
    truth(
      "SELECT count(*) FROM clockgrove.inspector_accesses WHERE subject = 'ingestion' AND decision = 'deny'",
    );
  const auditedBefore = Number(await audited());
  expect(await post(foreign, "session-b")).toEqual(refused);
  expect(await post(body("delta", "delta", { spaceId: "space-unknown" }))).toEqual(refused);
  await grants("array_remove(grants,'runtime:world-ingest')");
  try {
    expect(await post(body("delta", "delta"))).toEqual(refused);
  } finally {
    await grants("array_append(grants,'runtime:world-ingest')");
  }
  // A membership the authorizer admits but the insert policy does not (committed an hour ahead):
  // the policy's 403 is audited too.
  expect(await post(body("delta", "delta"), "session-later")).toEqual(refused);
  expect(await rows()).toBe(before);
  // Each refusal is audited, as the inspector's routes audit theirs.
  expect(Number(await audited())).toBe(auditedBefore + 4);
}, 60_000);

/** A process killed right after the transition into `point` commits: every later call fails. */
function killedAfter(point: string): Wrap {
  // Shared by every step attempt's ports: once dead, every later call of the run fails.
  let dead = false;
  return (ports: IngestionPorts): IngestionPorts => {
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
    // The chunked point stands for the steps after the store: its transaction writes the chunks.
    for (const point of [
      "requested",
      "policy_validated",
      "artifact_stored",
      "chunked",
      "indexed",
    ]) {
      const text = `epsilon ${point}`;
      const id = requestIdOf(text, point);
      expect((await post(body(text, point))).body).toEqual({
        requestId: id,
        state: "requested",
      });
      const envelope = started!;
      if (point !== "requested")
        await expect(run(envelope, killedAfter(point))).rejects.toThrow("crash");
      expect((await row(id)).split(" ")[0]).toBe(point);
      expect(await run(envelope)).toBe("available");
      expect(await events(id)).toBe(AVAILABLE_EVENTS);
      expect(await receipts(id)).toBe("8");
      expect(await artifact(artifactIdOf(text))).toBe("1 aes-256-gcm-v1");
    }
    let attemptsDown = 0;
    starter = (envelope) =>
      run(envelope, (ports) => ({
        ...ports,
        artifacts: new Proxy(ports.artifacts, {
          // Every store attempt calls the artifact store once before it fails.
          get: () => async () => {
            attemptsDown += 1;
            throw new Error("artifact store down");
          },
        }),
      }));
    const failed = requestIdOf("zeta", "zeta-1");
    expect((await post(body("zeta", "zeta-1"))).status).toBe(202);
    expect(attemptsDown).toBe(4);
    expect(await row(failed)).toBe("failed store - -");
    expect(await events(failed)).toBe(
      `1 requested principal-a committed allow,2 policy_validated ${SYSTEM} committed allow,3 failed ${SYSTEM} committed allow`,
    );
    expect(await artifact(artifactIdOf("zeta"))).toBe("0 -");
    // A repeat reads the failed end and the step that ran out of retries, and starts nothing.
    expect(await post(body("zeta", "zeta-1"))).toEqual({
      status: 202,
      body: { requestId: failed, state: "failed", failedStep: "store" },
    });
    expect(attemptsDown).toBe(4);
    starter = realRun;
    const retried = requestIdOf("zeta", "zeta-2");
    expect((await post(body("zeta", "zeta-2"))).body).toMatchObject({
      requestId: retried,
    });
    expect(await row(retried)).toBe(`available - - ${artifactIdOf("zeta")}`);
    expect(await artifact(artifactIdOf("zeta"))).toBe("1 aes-256-gcm-v1");
    // The last attempt commits but its reply is lost: the run carries on from the committed state.
    let attempts = 0;
    starter = (envelope) =>
      run(envelope, (ports) => ({
        ...ports,
        store: new Proxy(ports.store, {
          get: (target, name) => {
            const method = Reflect.get(target, name) as (...args: unknown[]) => Promise<unknown>;
            return async (...args: unknown[]) => {
              const result = await method.apply(target, args);
              if (
                name === "transition" &&
                (args[2] as IngestionTransition).to === "artifact_stored"
              )
                throw new Error("reply lost");
              return result;
            };
          },
        }),
        artifacts: new Proxy(ports.artifacts, {
          get: (target, name) => {
            const method = Reflect.get(target, name) as (...args: unknown[]) => Promise<unknown>;
            return async (...args: unknown[]) => {
              if (name === "put" && ++attempts < 4) throw new Error("artifact store down");
              return method.apply(target, args);
            };
          },
        }),
      }));
    const lost = requestIdOf("eta", "eta");
    await post(body("eta", "eta"));
    expect(attempts).toBe(4);
    expect(await row(lost)).toBe(`available - - ${artifactIdOf("eta")}`);
    expect(await events(lost)).toBe(AVAILABLE_EVENTS);
    // The put commits but the `artifact_stored` transition never does: the failed request still
    // cites the stored artifact, so deleting the source can reach its bytes.
    starter = (envelope) =>
      run(envelope, (ports) => ({
        ...ports,
        store: new Proxy(ports.store, {
          get: (target, name) => {
            const method = Reflect.get(target, name) as (...args: unknown[]) => Promise<unknown>;
            return async (...args: unknown[]) => {
              if (
                name === "transition" &&
                (args[2] as IngestionTransition).to === "artifact_stored"
              )
                throw new Error("database down");
              return method.apply(target, args);
            };
          },
        }),
      }));
    const orphan = requestIdOf("lambda", "lambda");
    expect((await post(body("lambda", "lambda"))).status).toBe(202);
    expect(await row(orphan)).toBe(`failed store - ${artifactIdOf("lambda")}`);
    expect(await artifact(artifactIdOf("lambda"))).toBe("1 aes-256-gcm-v1");
  } finally {
    starter = realRun;
  }
}, 90_000);

it("restarts an ended instance of an open request, tenant-scoped, and sweeps stalled requests", async () => {
  const calls: string[] = [];
  const binding = (status: string) => ({
    createBatch: async (inputs: readonly { readonly id: string }[]) => {
      calls.push(`create ${inputs.map((input) => input.id).join(",")}`);
      return [];
    },
    get: async (id: string) => ({
      status: async () => ({ status }),
      terminate: async () => undefined,
      restart: async () => {
        calls.push(`restart ${id}`);
      },
    }),
  });
  starter = async () => undefined;
  try {
    await post(body("theta", "theta"));
  } finally {
    starter = realRun;
  }
  const envelope = started!;
  const id = await startIngestionWorkflow(binding("running"), envelope);
  expect(id).toBe(
    `v1-IngestionWorkflow-${sha(frame(["clockgrove-workflow-v1", "IngestionWorkflow", "request", "tenant-a", envelope.requestId]))}`,
  );
  for (const status of ["errored", "terminated", "complete", "queued"])
    await startIngestionWorkflow(binding(status), envelope);
  expect(calls).toEqual([
    `create ${id}`,
    `create ${id}`,
    `restart ${id}`,
    `create ${id}`,
    `restart ${id}`,
    `create ${id}`,
    `restart ${id}`,
    `create ${id}`,
  ]);
  expect(
    await startIngestionWorkflow(binding("running"), {
      ...envelope,
      tenantId: decodeOpaqueId("tenant-b", "TenantId"),
    }),
  ).not.toBe(id);
  // The sweep finds a request once no step has moved it for 15 minutes.
  const open = (limit = 25) =>
    withClient(cluster.fixture.environment, (client) =>
      new PostgreSqlIngestionStore(client).openRequests(limit),
    );
  expect((await open()).map((found) => found.requestId)).not.toContain(envelope.requestId);
  starter = async () => undefined;
  try {
    await post(body("iota", "iota"));
  } finally {
    starter = realRun;
  }
  const other = started!;
  // theta stalled longer ago than iota, so a page ordered only by updated_at would always be theta.
  await truth(
    `SET session_replication_role = replica; UPDATE clockgrove.ingestion_requests SET updated_at = updated_at - CASE request_id WHEN '${envelope.requestId}' THEN interval '20 minutes' ELSE interval '16 minutes' END WHERE request_id IN ('${envelope.requestId}', '${other.requestId}')`,
  );
  // Each pick rotates the request behind requests not yet picked without writing its row: the row
  // version (xmin) and updated_at stay, so the staged source is never re-checked or rehashed.
  const rows = `SELECT string_agg(xmin::text || ' ' || updated_at::text, ',' ORDER BY request_id) FROM clockgrove.ingestion_requests WHERE request_id IN ('${envelope.requestId}', '${other.requestId}')`;
  const before = await truth(rows);
  expect(await open(1)).toEqual([envelope]);
  expect(await open(1)).toEqual([other]);
  expect(await open(1)).toEqual([envelope]);
  expect(await truth(rows)).toBe(before);
  expect(await truth("SELECT count(*) FROM clockgrove.ingestion_reconcile_picks")).toBe("2");
  // The cron's sweep starts each stalled request's Workflow and counts a restart that throws.
  const thetaId = await ingestionWorkflowInstanceId(envelope.tenantId, envelope.requestId);
  const iotaId = await ingestionWorkflowInstanceId(other.tenantId, other.requestId);
  const swept: string[] = [];
  const env = {
    HYPERDRIVE: {
      connectionString: connectionString(cluster.fixture.environment),
    },
    INGESTION_WORKFLOW: {
      createBatch: async (inputs: readonly { readonly id: string }[]) => {
        swept.push(...inputs.map((input) => `create ${input.id}`));
        return [];
      },
      get: async (id: string) => ({
        status: async () => ({ status: "errored" }),
        terminate: async () => undefined,
        restart: async () => {
          if (id === thetaId) throw new Error("restart refused");
          swept.push(`restart ${id}`);
        },
      }),
    },
  } as unknown as RuntimeEnvironment;
  expect(await reconcileOpenIngestion(env)).toEqual({
    reconciled: 1,
    caseFailures: 1,
  });
  expect(swept.sort()).toEqual(
    [`create ${iotaId}`, `create ${thetaId}`, `restart ${iotaId}`].sort(),
  );
  expect(await run(envelope)).toBe("available");
  expect(await run(other)).toBe("available");
  expect(await open()).toEqual([]);
  // The sweep removes the picks of requests that are no longer open.
  expect(await truth("SELECT count(*) FROM clockgrove.ingestion_reconcile_picks")).toBe("0");
  expect(await reconcileOpenIngestion(env)).toEqual({
    reconciled: 0,
    caseFailures: 0,
  });
}, 60_000);

async function remove(requestId: string, credential = "session-a", scope = SCOPE) {
  const response = await worker.fetch(
    new Request("http://local.test/v1/runtime/ingestion/deletions", {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify({ version: 1, ...scope, requestId }),
    }),
  );
  return { status: response.status, body: await response.json() };
}
const tombstones = (artifactId: string) =>
  truth(
    `SELECT count(*)||' '||coalesce(min(principal_id),'-') FROM clockgrove.artifact_tombstones WHERE artifact_id='${artifactId}'`,
  );
/** Whether the artifact's sealed object is still in the bucket. */
const inBucket = async (artifactId: string) =>
  bucket.objects.has(
    await truth(
      `SELECT storage_key FROM clockgrove.artifact_references WHERE artifact_id='${artifactId}'`,
    ),
  );
/** Reads an artifact as the request's world system principal through the store. */
const readArtifact = async (requestId: string, artifactId: string) => {
  const partitionId = await truth(
    `SELECT partition_id FROM clockgrove.ingestion_requests WHERE request_id='${requestId}'`,
  );
  const envelope = {
    ...SCOPE,
    privacyClass: "conversation",
  } as unknown as IngestionWorkflowEnvelope;
  return withClient(cluster.fixture.environment, (client) =>
    new PostgreSqlArtifactStore(client, { keyring, bucket }).get(
      ingestionSystemAuthorization(envelope),
      { ...SCOPE, partitionId, artifactId } as never,
    ),
  );
};
const ENDED = (end: string) => `${AVAILABLE_EVENTS},9 ${end} ${SYSTEM} committed allow`;

it("deletes a requester's source: every request citing its artifact ends deleted, the artifact is tombstoned and its bytes erased", async () => {
  const text = "mu source";
  const base = artifactIdOf(text);
  const first = requestIdOf(text, "mu-1");
  const second = requestIdOf(text, "mu-2");
  await post(body(text, "mu-1"));
  await post(body(text, "mu-2"));
  expect([await row(first), await row(second)]).toEqual([
    `available - - ${base}`,
    `available - - ${base}`,
  ]);
  expect(await inBucket(base)).toBe(true);
  expect([await chunkCount(first), await chunkCount(second)]).toEqual(["1", "1"]);
  // Another principal's request in the caller's own scope is not found.
  const foreign = `ingestion:${sha("foreign")}`;
  await truth(
    `INSERT INTO clockgrove.ingestion_requests (tenant_id, world_id, timeline_id, space_id,
       partition_id, request_id, principal_id, source_sha256, media_type, byte_length, privacy_class,
       authority_mode, target_space_ids, retention, refresh, client_request_key, request_hash, state,
       staged_source, command_id, authority_decision_id)
     SELECT tenant_id, world_id, timeline_id, space_id, partition_id, '${foreign}', 'principal-other',
       encode(sha256('\\x6361'::bytea), 'hex'), media_type, 2, privacy_class, authority_mode,
       target_space_ids, retention, refresh, 'foreign', request_hash, 'requested', '\\x6361'::bytea, command_id,
       authority_decision_id
       FROM clockgrove.ingestion_requests WHERE request_id = '${requestIdOf("theta", "theta")}'`,
  );
  const before = await rows();
  const notFound = { status: 404, body: { error: "ingestion_request_not_found" } };
  expect(await remove(foreign)).toEqual(notFound);
  expect(await remove(`ingestion:${sha("unknown")}`)).toEqual(notFound);
  // A scope the caller holds no ingest grant in (an unknown space, another tenant), and a principal
  // without the grant, are refused before anything is read.
  const refused = { status: 403, body: { error: "authorization_refused" } };
  expect(await remove(first, "session-a", { ...SCOPE, spaceId: "space-unknown" })).toEqual(refused);
  const tenantB = {
    tenantId: "tenant-b",
    worldId: "world-b",
    timelineId: "timeline-b",
    spaceId: "space-b",
  };
  expect(await remove(first, "session-a", tenantB)).toEqual(refused);
  expect(await remove(first, "session-b", tenantB)).toEqual(refused);
  expect(await remove(first, "session-b")).toEqual(refused);
  expect(await remove(requestIdOf("gamma grant", "grant"))).toEqual({
    status: 409,
    body: { error: "ingestion_request_not_deletable" },
  });
  expect(await rows()).toBe(before);

  const deletes = bucket.deletes;
  expect(await remove(first)).toEqual({
    status: 202,
    body: { requestId: first, state: "available" },
  });
  expect([await row(first), await row(second)]).toEqual([
    `deleted - - ${base}`,
    `deleted - - ${base}`,
  ]);
  expect([await events(first), await events(second)]).toEqual([ENDED("deleted"), ENDED("deleted")]);
  // Deleting a source removes its chunks; nothing is rebuilt from its erased bytes.
  expect([await chunkCount(first), await chunkCount(second)]).toEqual(["0", "0"]);
  // The deletion order's receipt is the requester's, the move's the system principal's.
  expect([await receipts(first), await receipts(second)]).toEqual(["10", "9"]);
  expect([await indexCount(first), await indexCount(second)]).toEqual(["0", "0"]);
  const lateEnvelope = { ...started!, requestId: first };
  await indexConsumer().consume(
    ingestionIndexMessage(lateEnvelope, {
      ordinal: 0,
      contentSha256: sha(text),
    }),
    (body) => body,
  );
  expect(await indexCount(first)).toBe("0");
  expect(
    await truth(
      `SELECT principal_id FROM clockgrove.ingestion_deletions WHERE request_id='${first}'`,
    ),
  ).toBe("principal-a");
  expect(await tombstones(base)).toBe(`1 ${SYSTEM}`);
  // History and hash stay; the bytes are gone and the store refuses to read them.
  expect(await artifact(base)).toBe("1 aes-256-gcm-v1");
  expect(
    await truth(
      `SELECT DISTINCT source_sha256 FROM clockgrove.ingestion_requests WHERE request_id IN ('${first}','${second}')`,
    ),
  ).toBe(sha(text));
  expect(await inBucket(base)).toBe(false);
  expect(bucket.deletes).toBe(deletes + 1);
  await expect(readArtifact(first, base)).rejects.toBeInstanceOf(ArtifactTombstonedError);
  // A repeat answers the current state and writes nothing.
  const after = await rows();
  expect(await remove(first)).toEqual({
    status: 202,
    body: { requestId: first, state: "deleted" },
  });
  expect(await remove(second)).toEqual({
    status: 409,
    body: { error: "ingestion_request_not_deletable" },
  });
  expect(await rows()).toBe(after);
  expect(await tombstones(base)).toBe(`1 ${SYSTEM}`);
  // The same bytes and scope again are stored as the artifact's next generation.
  const again = requestIdOf(text, "mu-3");
  await post(body(text, "mu-3"));
  expect(await row(again)).toBe(`available - - ${base}:2`);
  expect(await inBucket(`${base}:2`)).toBe(true);
  expect(Buffer.from((await readArtifact(again, `${base}:2`)).bytes).toString()).toBe(text);
}, 60_000);

it("stores the next generation when the artifact a store step read for reuse is tombstoned before its move", async () => {
  const text = "pi source";
  const base = artifactIdOf(text);
  const first = requestIdOf(text, "pi-1");
  const second = requestIdOf(text, "pi-2");
  await post(body(text, "pi-1"));
  starter = async () => undefined;
  try {
    await post(body(text, "pi-2"));
  } finally {
    starter = realRun;
  }
  const envelope = started!;
  expect(await row(second)).toBe("requested - - -");
  // The store step reads the stored artifact for reuse; before its move commits, the first source is
  // deleted, its artifact tombstoned and its bytes erased.
  let reads = 0;
  const deletedAfterRead: Wrap = (ports) => ({
    ...ports,
    artifacts: new Proxy(ports.artifacts, {
      get: (target, name) => {
        const method = (Reflect.get(target, name) as (...args: unknown[]) => unknown).bind(target);
        if (name !== "get") return method;
        return async (...args: unknown[]) => {
          const result = await method(...args);
          reads += 1;
          if (reads === 1) {
            expect(await remove(first)).toEqual({
              status: 202,
              body: { requestId: first, state: "available" },
            });
          }
          return result;
        };
      },
    }),
  });
  expect(await run(envelope, deletedAfterRead)).toBe("available");
  expect(await row(first)).toBe(`deleted - - ${base}`);
  expect(await tombstones(base)).toBe(`1 ${SYSTEM}`);
  expect(await inBucket(base)).toBe(false);
  // The move citing the tombstoned artifact was refused; the retry stored the next generation.
  expect(await row(second)).toBe(`available - - ${base}:2`);
  expect(await events(second)).toBe(AVAILABLE_EVENTS);
  expect(Buffer.from((await readArtifact(second, `${base}:2`)).bytes).toString()).toBe(text);
}, 60_000);

it("supersedes an older source under the same key, and retires an ephemeral source after 30 days", async () => {
  const supersede = { refresh: "supersede" };
  const older = requestIdOf("nu one", "nu");
  const newer = requestIdOf("nu two", "nu");
  await post(body("nu one", "nu", supersede));
  expect(await row(older)).toBe(`available - - ${artifactIdOf("nu one")}`);
  await post(body("nu two", "nu", supersede));
  expect(await row(older)).toBe(`superseded - - ${artifactIdOf("nu one")}`);
  expect(await events(older)).toBe(ENDED("superseded"));
  expect(await tombstones(artifactIdOf("nu one"))).toBe(`1 ${SYSTEM}`);
  expect(await inBucket(artifactIdOf("nu one"))).toBe(false);
  expect(await row(newer)).toBe(`available - - ${artifactIdOf("nu two")}`);
  expect(await events(newer)).toBe(AVAILABLE_EVENTS);
  expect(await tombstones(artifactIdOf("nu two"))).toBe("0 -");
  // The new version is extracted afresh; the old one keeps no chunk.
  expect([await chunkCount(older), await chunkCount(newer)]).toEqual(["0", "1"]);
  expect([await indexCount(older), await indexCount(newer)]).toEqual(["0", "1"]);
  expect((await chunkRows(newer))[0]?.content).toBe("nu two");

  const ephemeral = requestIdOf("xi", "xi");
  await post(body("xi", "xi", { retention: "ephemeral" }));
  const envelope = started!;
  // Not yet due: a run settles nothing.
  expect(await run(envelope)).toBe("available");
  expect(await events(ephemeral)).toBe(AVAILABLE_EVENTS);
  await truth(
    `SET session_replication_role = replica; UPDATE clockgrove.ingestion_requests SET updated_at = updated_at - interval '31 days' WHERE request_id = '${ephemeral}'`,
  );
  expect(await run(envelope)).toBe("retired");
  expect(await row(ephemeral)).toBe(`retired - - ${artifactIdOf("xi")}`);
  expect(await events(ephemeral)).toBe(ENDED("retired"));
  expect(await receipts(ephemeral)).toBe("9");
  expect(await tombstones(artifactIdOf("xi"))).toBe(`1 ${SYSTEM}`);
  expect(await inBucket(artifactIdOf("xi"))).toBe(false);
  // A rerun of the ended request writes nothing more.
  const after = await rows();
  expect(await run(envelope)).toBe("retired");
  expect(await rows()).toBe(after);
}, 60_000);

it("settles a deletion whose erase crashes, and a restart erases the bytes without a second event or tombstone", async () => {
  const text = "omicron";
  const id = requestIdOf(text, "omicron");
  await post(body(text, "omicron"));
  let erases = 0;
  const eraseDown: Wrap = (ports) => ({
    ...ports,
    artifacts: new Proxy(ports.artifacts, {
      get: (target, name) =>
        name === "erase"
          ? async () => {
              erases += 1;
              throw new Error("bucket down");
            }
          : (Reflect.get(target, name) as (...args: unknown[]) => unknown).bind(target),
    }),
  });
  starter = async () => undefined;
  try {
    expect(await remove(id)).toEqual({ status: 202, body: { requestId: id, state: "available" } });
  } finally {
    starter = realRun;
  }
  const envelope = started!;
  expect(await row(id)).toBe(`available - - ${artifactIdOf(text)}`);
  await expect(run(envelope, eraseDown)).rejects.toThrow("bucket down");
  expect(erases).toBe(4);
  expect(await row(id)).toBe(`deleted - - ${artifactIdOf(text)}`);
  expect(await tombstones(artifactIdOf(text))).toBe(`1 ${SYSTEM}`);
  expect(await inBucket(artifactIdOf(text))).toBe(true);
  await expect(readArtifact(id, artifactIdOf(text))).rejects.toBeInstanceOf(
    ArtifactTombstonedError,
  );
  const before = await rows();
  expect(await run(envelope)).toBe("deleted");
  expect(await inBucket(artifactIdOf(text))).toBe(false);
  expect(await rows()).toBe(before);
  expect(await events(id)).toBe(ENDED("deleted"));
  expect(await receipts(id)).toBe("10");
  expect(await tombstones(artifactIdOf(text))).toBe(`1 ${SYSTEM}`);
}, 60_000);

it("refuses a request with 429 once the world holds 1,000 open or live requests, writing nothing", async () => {
  // Requests waiting for their Workflow count from their insert: fill world-a to 1,000 with requests
  // still in `requested`, written as the database owner over an existing request's decision.
  const counted =
    "SELECT count(*) FROM clockgrove.ingestion_requests WHERE world_id='world-a' AND state IN ('requested','policy_validated','artifact_stored','available')";
  await truth(
    `INSERT INTO clockgrove.ingestion_requests (tenant_id, world_id, timeline_id, space_id,
       partition_id, request_id, principal_id, source_sha256, media_type, byte_length, privacy_class,
       authority_mode, target_space_ids, retention, refresh, client_request_key, request_hash, state,
       staged_source, command_id, authority_decision_id)
     SELECT r.tenant_id, r.world_id, r.timeline_id, r.space_id, r.partition_id,
       'ingestion:cafe' || lpad(to_hex(n), 60, '0'), r.principal_id, encode(sha256('\\x6361'::bytea), 'hex'),
       'text/plain', 2, r.privacy_class, r.authority_mode, r.target_space_ids, r.retention, r.refresh,
       'cap-' || n, r.request_hash, 'requested', '\\x6361'::bytea, r.command_id, r.authority_decision_id
       FROM clockgrove.ingestion_requests r,
            generate_series(1, ${INGESTION_MAX_LIVE_SOURCES_PER_WORLD} - (${counted})) AS n
      WHERE r.request_id = '${requestIdOf("alpha source", "alpha")}'`,
  );
  // The contract's cap is the one the database enforces.
  expect(await truth(counted)).toBe(String(INGESTION_MAX_LIVE_SOURCES_PER_WORLD));
  const before = await rows();
  expect(await post(body("kappa", "kappa"))).toEqual({
    status: 429,
    body: { error: "world_source_limit_reached" },
  });
  expect(await rows()).toBe(before);
  // One of them failing frees a place.
  await truth(
    "UPDATE clockgrove.ingestion_requests SET state='failed', failed_step='policy', staged_source=NULL WHERE client_request_key='cap-1'",
  );
  expect((await post(body("kappa", "kappa"))).status).toBe(202);
}, 60_000);

it("records captured weather with its pinned time mapping, retries its command receipt and skips stale evidence", async () => {
  const principalId = "principal-a";
  const adapterId = "fixture.weather-capture";
  const sourceId = "fixture.weather-mast";
  const resource = {
    id: "fixture.captured-observations",
    path: "policies/captured-observations.json",
    version: 1,
  };
  const policy = encodeResource({
    type: EXTERNAL_OBSERVATION_POLICY_TYPE,
    schemaVersion: 1,
    adapterId,
    adapterVersion: 1,
    sourceId,
    principalId: decodeOpaqueId(principalId, "PrincipalId"),
    maxAgeMs: 3000,
    timeMapping: "pack-clock",
  } satisfies ExternalObservationPolicy);
  const base = (await testWorld()).source;
  const manifest = base.manifest as { policies: readonly unknown[] };
  const packed = await packWorld({
    ...base,
    manifest: {
      ...manifest,
      policies: [...manifest.policies, { ...resource, sha256: sha(Buffer.from(policy)) }],
    },
    resources: { ...base.resources, [resource.path]: policy },
  });
  if (packed.behavior === null) throw new Error("fixture pack behavior required");
  const provisioned = await provisionTestWorld(
    cluster.fixture,
    { ...packed, behavior: packed.behavior },
    principalId,
  );
  const scope = { ...provisioned.partition.target, spaceId: provisioned.partition.route.spaceId };
  const arrival = "2026-01-01T00:00:05.000Z";
  await truth(`
    INSERT INTO clockgrove.world_memberships
      (tenant_id, world_id, timeline_id, space_id, principal_id, membership_id, persona_id,
       roles, grants, privacy_ceiling, committed_at)
    VALUES ('${scope.tenantId}', '${scope.worldId}', '${scope.timelineId}', '${scope.spaceId}',
       '${principalId}', 'membership-captured-weather', 'persona-captured-weather',
       ARRAY['world-member'], ARRAY['runtime:world-ingest','runtime:world-operate','runtime:world-command'],
       '{"version":1,"allowedCategories":["public_scene","conversation"]}', now());
    CREATE FUNCTION public.fixture_captured_arrival() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      NEW.created_at := '${arrival}';
      RETURN NEW;
    END $$;
    CREATE TRIGGER fixture_captured_arrival BEFORE INSERT ON clockgrove.ingestion_requests
      FOR EACH ROW WHEN (NEW.world_id = '${scope.worldId}')
      EXECUTE FUNCTION public.fixture_captured_arrival();
  `);

  const withRuntime = <T>(callback: (client: PostgreSqlClient) => Promise<T>) =>
    withClient(cluster.fixture.environment, callback);
  const withOwner = <T>(callback: (owner: PostgreSqlCommandOwner) => Promise<T>) =>
    withRuntime((client) => callback(new PostgreSqlCommandOwner(client)));
  let submissions = 0;
  let normalized = 0;
  let loseResponse = true;
  const wrap: Wrap = (ports) => ({
    ...ports,
    externalObservations: {
      policy: (authorization, record) =>
        withRuntime((client) => {
          normalized += 1;
          return capturedObservationPorts(client, dependencies).policy(authorization, record);
        }),
      propose: (record, observation, commandId) =>
        withRuntime((client) =>
          capturedObservationPorts(client, dependencies).propose(record, observation, commandId),
        ),
    },
  });
  const dependencies: Parameters<typeof capturedObservationPorts>[1] = {
    withOwner,
    worldAuthority: {
      resolveWorld: (principal, target) =>
        withClient(
          cluster.fixture.environment,
          (client) =>
            new PostgreSqlWorldAuthorizationReader(client).resolveWorld(principal, target),
          cluster.fixture.environment.PGDATABASE,
          "clockgrove_world_reader",
        ),
    },
    submit: async (input, context) => {
      submissions += 1;
      const result = await withOwner((owner) =>
        owner.submit(input, context, () => BigInt(Date.parse("2026-01-01T00:00:00.000Z"))),
      );
      if (loseResponse) {
        loseResponse = false;
        throw new Error("simulated lost response after the world command committed");
      }
      return result;
    },
  };

  const traceId = "aabbccddeeff00112233445566778899";
  let dispatched: IngestionWorkflowParams;
  starter = (envelope) =>
    startIngestionWorkflow(
      {
        createBatch: async ([input]) => {
          dispatched = input!.params;
          return [];
        },
        get: async () => ({
          status: async () => ({ status: "running" }),
          restart: async () => undefined,
          terminate: async () => undefined,
        }),
      },
      envelope,
    );
  const capture = async (bytes: string | Buffer, key: string) => {
    const response = await post(
      body(bytes, key, {
        ...scope,
        targetSpaceIds: [scope.spaceId],
        authorityMode: "trusted-external-observation",
      }),
      "session-a",
      `00-${traceId}-1234567812345678-01`,
    );
    expect(response.status).toBe(202);
    expect(started?.worldId).toBe(scope.worldId);
    return started!;
  };
  const recorded = (envelope: IngestionWorkflowEnvelope) =>
    withRuntime(async (client) => {
      const record = await new PostgreSqlIngestionStore(client).read(
        ingestionSystemAuthorization(envelope),
        envelope,
      );
      if (record === undefined) throw new Error("fixture request not readable");
      return record;
    });
  const resultHash = () =>
    truth(`
    SELECT state_hash FROM clockgrove.partition_states
      WHERE tenant_id='${scope.tenantId}' AND partition_id='${provisioned.partition.route.partitionId}'`);
  const weatherEvents = () =>
    truth(`
    SELECT count(*) FROM clockgrove.events
      WHERE tenant_id='${scope.tenantId}' AND world_id='${scope.worldId}' AND event_type='weather.changed'`);
  try {
    const raw = fixture("captured-rain.json");
    const fresh = await capture(raw, "captured-rain-fresh");
    const graphTraces: (string | undefined)[] = [];
    const workflow = new TestIngestionWorkflow((ports) => ({
      ...wrap(ports),
      graphExtraction: async () => {
        graphTraces.push(currentTrace()?.traceId);
      },
    }));
    expect((await workflow.run({ payload: dispatched! }, step as never)).state).toBe("available");
    expect(graphTraces).toEqual([traceId]);
    const first = await recorded(fresh);
    const artifactId = first.artifactId;
    if (artifactId === undefined) throw new Error("captured source artifact is missing");
    expect(await artifact(artifactId)).toBe("1 aes-256-gcm-v1");
    expect(await events(fresh.requestId)).toContain(
      `8 observation_recorded system:world:${scope.worldId} committed allow`,
    );
    const stored = await withRuntime((client) =>
      healthy(client).artifacts.get(ingestionSystemAuthorization(fresh), {
        ...scope,
        partitionId: first.partitionId,
        artifactId,
      }),
    );
    expect(Buffer.from(stored.bytes)).toEqual(raw);
    expect(first.observation).toMatchObject({
      rawArtifactId: first.artifactId,
      rawSha256: sha(raw),
      kind: "rain-intensity",
      value: 7200,
      unit: "basis-points",
      observedAt: "2026-01-01T00:00:04.000Z",
      arrivedAt: arrival,
      adapterId,
      adapterVersion: 1,
      sourceId,
      freshness: "fresh",
      mapping: {
        policyRef: `${resource.id}@1`,
        simulationEpoch: "100000",
        simulationTime: "104000",
        rate: "1",
      },
    });
    expect(first.observationInterpretation).toMatchObject({
      observationId: first.observation?.observationId,
      principalId,
      status: "accepted",
    });
    const command = first.observationInterpretation;
    if (command?.status !== "accepted") throw new Error("fixture proposal did not commit");
    expect(
      await truth(
        `SELECT trace_id FROM clockgrove.command_receipts WHERE tenant_id='${scope.tenantId}' AND command_id='${command.commandId}'`,
      ),
    ).toBe(traceId);
    const weather = JSON.parse(
      await truth(`
      SELECT jsonb_build_object('principalId', attribution->>'principalId',
                                'simulationTime', simulation_time, 'kernel', payload->'kernelEvent')
        FROM clockgrove.events WHERE command_id='${command.commandId}' AND event_type='weather.changed'`),
    );
    expect(weather).toMatchObject({ principalId, simulationTime: 100000 });
    expect(decodeCanonicalNode(weather.kernel)).toMatchObject({ payload: { rainIntensity: 7200 } });
    expect(submissions).toBe(1);
    expect(normalized).toBe(1);
    const hash = await resultHash();
    expect(hash).toMatch(/^[a-f0-9]{64}$/u);
    expect(await run(fresh, wrap)).toBe("available");
    expect(await recorded(fresh)).toEqual(first);
    expect(await resultHash()).toBe(hash);
    const replay = await withRuntime((client) => {
      const authorization = {
        ...ingestionSystemAuthorization(fresh),
        privacyCeiling: {
          version: 1,
          allowedCategories: [
            "public_scene",
            "private_cognition",
            "conversation",
            "operator_evidence",
          ],
        },
      } as const;
      return verifyPartitionReplay(
        authorization,
        { ...scope, partitionId: provisioned.partition.route.partitionId },
        "exact",
        {
          events: new JournalRangeReader(
            new PostgreSqlJournalRangeSource(client, authorization),
            JOURNAL_EVENT_REGISTRY,
          ),
          birth: new PostgreSqlWorldProvisioningStore(client),
          snapshots: new PostgreSqlSnapshotStore(client),
          artifacts: new PostgreSqlArtifactStore(client),
          decodeResource,
        },
      );
    });
    expect(replay.mismatches).toEqual([]);
    expect(replay.full.stateHash).toBe(hash);
    expect(normalized).toBe(1);

    const duplicate = await capture(raw, "captured-rain-duplicate");
    expect(await run(duplicate, wrap)).toBe("available");
    expect((await recorded(duplicate)).observationInterpretation).toEqual(command);
    expect(submissions).toBe(1);

    const stale = await capture(
      raw.toString().replace("2026-01-01T00:00:04", "2025-12-31T23:00:00"),
      "captured-rain-stale",
    );
    expect(await run(stale, wrap)).toBe("available");
    const staleRecord = await recorded(stale);
    expect(staleRecord.observation).toMatchObject({
      freshness: "stale",
      mapping: { simulationTime: "0" },
    });
    expect(staleRecord.observationInterpretation).toEqual({
      status: "stale",
      principalId,
      observationId: staleRecord.observation?.observationId,
    });

    await truth(`
      UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-command')
       WHERE tenant_id='${scope.tenantId}' AND membership_id='membership-captured-weather'`);
    const refused = await capture(
      raw.toString().replace("00:00:04", "00:00:03").replace("7200", "7130"),
      "captured-rain-refused",
    );
    expect(await run(refused, wrap)).toBe("available");
    const recordedRefusal = await recorded(refused);
    expect(recordedRefusal.observation?.freshness).toBe("fresh");
    expect(recordedRefusal.observationInterpretation).toMatchObject({
      status: "refused",
      principalId,
      observationId: recordedRefusal.observation?.observationId,
      reason: "runtime-grant-missing",
    });
    const refusal = recordedRefusal.observationInterpretation;
    if (refusal?.status !== "refused") throw new Error("fixture proposal was not refused");
    expect(
      await truth(`
      SELECT concat_ws(' ', outcome, reason_code, attribution->>'principalId')
        FROM clockgrove.authority_decisions WHERE command_id='${refusal.commandId}'`),
    ).toBe(`deny runtime-grant-missing ${principalId}`);
    expect(submissions).toBe(1);
    expect(await weatherEvents()).toBe("1");
    expect(await resultHash()).toBe(hash);
  } finally {
    starter = realRun;
    await truth(
      "DROP TRIGGER fixture_captured_arrival ON clockgrove.ingestion_requests; DROP FUNCTION public.fixture_captured_arrival()",
    );
  }
}, 60_000);
