import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/application";
import {
  type AuthoringWorkflowSnapshot,
  decodeAuthoringWorkflowSnapshot,
  decodeAuthoringWorkflowView,
  decodeBrowserScope,
  decodeLivingScene,
  decodeWorldStatus,
} from "@clockgrove/contracts";
import { Client } from "pg";
import type { RuntimeStateView } from "../src/inspector.js";
import { mintTestOwnerToken, TEST_OWNER_PRINCIPAL } from "./hosted-fixture.js";
import { type LocalWorldReady, runLocalWorld } from "./world.js";
import { FIXTURE_PACK, worldScope } from "./world-pack.js";

type Mode = "start" | "resume";
type Target = Pick<LocalWorldReady, "origin" | "owner" | "scope"> & {
  author: LocalWorldReady["owner"];
};

function previewRecord(snapshot: AuthoringWorkflowSnapshot, runId: string) {
  const { applicationRunId, state, revision, evidence } = snapshot;
  const { branchTimelineId, previewReceipts = [], promotionReceipts = [] } = evidence;
  assert.equal(applicationRunId, runId);
  assert(state === "preview_applying" || state === "preview_ready");
  const ready = state === "preview_ready";
  assert.equal(revision, ready ? 5n : 4n);
  assert(branchTimelineId?.startsWith("branch:"));
  assert.equal(previewReceipts.length, ready ? 1 : 0);
  assert.deepEqual(promotionReceipts, []);
  return {
    applicationRunId,
    state,
    revision: Number(revision),
    ...(ready ? { previewCompletedAt: new Date(Number(snapshot.enteredAt)).toISOString() } : {}),
    branchTimelineId,
    previewReceipts,
    promotionReceipts,
  };
}

async function preview(
  mode: Mode,
  applicationRunId: string,
  target: Target,
  hosted?: { changeset: unknown; prior: ReturnType<typeof previewRecord> | undefined },
) {
  const { owner, author, origin } = target;
  const scope = decodeBrowserScope(target.scope);
  // Limit hosted owner traffic to one poll per second. On loopback, observe short
  // transitions promptly without busy waiting, under the same cloud journey deadline.
  const pollMs = hosted ? 1_000 : 100;
  const signal = AbortSignal.timeout(120_000);
  const post = async (route: string, body: object, delivery?: Mode | "archive") => {
    const response = await fetch(`${origin}/v1/runtime/${route}`, {
      method: "POST",
      signal: delivery === "archive" ? AbortSignal.timeout(30_000) : signal,
      redirect: "error",
      headers: {
        authorization: `Bearer ${(delivery ? author : owner).credential}`,
        "content-type": "application/json",
        ...(delivery ? { "x-clockgrove-authoring": delivery } : {}),
      },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, `${route} HTTP ${response.status}`);
    return response;
  };
  const placement = async () => {
    const response = await post("runtime-state", { schemaVersion: 1, ...scope });
    return (decodeCanonicalNode(await response.json()) as RuntimeStateView).placement.value;
  };
  // The scripted showcase needs its first physical command and rule pass for a resumable cut.
  if (!hosted) {
    const head = await placement();
    const key = "wave7-local-weather";
    const response = await post("commands", {
      schemaVersion: 1,
      ...scope,
      routingEpoch: String(head.routingEpoch),
      authorityEpoch: String(head.routingEpoch),
      command: encodeCanonicalNode({
        schemaVersion: 1,
        commandId: key,
        type: "world.weather.set",
        target: {
          version: 1,
          tenantId: scope.tenantId,
          worldId: scope.worldId,
          timelineId: scope.timelineId,
          kind: "world",
          id: scope.worldId,
        },
        expected: { partitionRevision: head.projectionRevision },
        issuedAt: new Date().toISOString(),
        context: { version: 1, correlationId: key, requestId: key },
        attribution: { effectiveActorId: owner.principalId, causalRootActionId: key },
        payload: { schemaVersion: 2, rainIntensity: 9000 },
      }),
    });
    const command = decodeCanonicalNode(await response.json()) as { outcome: string };
    assert.equal(command.outcome, "committed");
    const status = decodeWorldStatus(
      await (await post("world-status", { version: 1, ...scope })).json(),
    );
    const settled = await post("clock/advance", {
      ...scope,
      throughMs: Number(status.clock.simulationTime),
    });
    assert.equal(((await settled.json()) as { complete: boolean }).complete, true);
  }
  const fresh = async () => {
    const head = await placement();
    return {
      changesetId: applicationRunId,
      intentSummary: "Preview rain on a separate branch.",
      source: { kind: "hand-authored", authorRef: author.principalId },
      base: {
        timelineId: scope.timelineId,
        heads: [{ partitionId: head.partitionId, revision: head.projectionRevision }],
      },
      requiredGrants: [{ grant: "world.author.resources" }],
      operations: [
        {
          opId: "rain",
          action: "seed",
          kind: "environment",
          field: "weather.rainIntensity",
          value: 2500,
        },
      ],
      assumptions: [],
      questions: [],
      expectedEffects: [],
      risks: [],
      compiler: { name: "hand", version: "1" },
    };
  };
  const request = {
    version: 1,
    ...scope,
    applicationRunId,
    changeset: encodeCanonicalNode(hosted?.changeset ?? (await fresh())),
  };
  const observe = async (delivery: Mode) => {
    for (;;) {
      const response = await post("authoring-workflow/start", request, delivery);
      const status = response.headers.get("x-clockgrove-authoring-status");
      const { snapshot, ...view } = decodeAuthoringWorkflowView(await response.json());
      assert.deepEqual(view, { version: 1, ...scope });
      assert.equal(snapshot.applicationRunId, applicationRunId);
      assert.deepEqual(snapshot.evidence.promotionReceipts ?? [], []);
      const starting = delivery === "start";
      if (
        starting
          ? // The protocol's start contract: the fork committed and the run is at, or entering, its wait.
            status === "waiting" || (status === "running" && snapshot.state === "preview_applying")
          : status === "complete"
      ) {
        assert.equal(snapshot.state, starting ? "preview_applying" : "preview_ready");
        return previewRecord(snapshot, applicationRunId);
      }
      assert(
        status === "queued" || status === "running" || status === "waiting",
        "Unexpected provider status",
      );
      await delay(pollMs, undefined, { signal });
    }
  };
  if (mode === "start") return observe("start");
  const before = hosted ? hosted.prior : await observe("start");
  const result = await observe("resume");
  try {
    assert(before);
    assert.equal(result.branchTimelineId, before.branchTimelineId);
    // Locally exercise the same redelivery as a hosted retry after a lost completion.
    const completed = hosted ? before : result;
    if (completed.state === "preview_ready") {
      const recovered = hosted ? result : await observe("resume");
      assert.deepEqual(recovered, completed);
    }
    if (hosted) {
      const deployedAt = process.env.CLOCKGROVE_STAGING_DEPLOY_COMPLETED_AT;
      assert(
        deployedAt &&
          result.previewCompletedAt &&
          Date.parse(result.previewCompletedAt) > Date.parse(deployedAt),
        "Preview must complete after redeploy",
      );
    }
    const scene = await post("scene", {
      version: 1,
      ...scope,
      timelineId: result.branchTimelineId,
    });
    // Wave 7 authors rain; the time-of-day environment beside it moves with the clock.
    assert.equal(decodeLivingScene(await scene.json()).weather.rainIntensity, 2500);
  } finally {
    const archived = await post("authoring-workflow/start", request, "archive");
    assert.equal(archived.headers.get("x-clockgrove-authoring-status"), "archived");
  }
  return result;
}

export async function localPreview(mode: Mode, runId: string) {
  const ready = Promise.withResolvers<LocalWorldReady>();
  const stop = Promise.withResolvers<void>();
  const workerScript = process.env.VITEST && process.env.CLOCKGROVE_TEST_LOCAL_WORKER;
  const running = runLocalWorld(
    {
      ...(workerScript && { workerScript }),
      pack: FIXTURE_PACK,
      scenario: "showcase",
      port: 0,
      sessionMs: 300_000,
      onRuntimeLog: () => {},
    },
    ready.resolve,
    stop.promise,
  );
  try {
    const world = await Promise.race([ready.promise, running]);
    assert(world?.author);
    return await preview(mode, runId, { ...world, author: world.author });
  } finally {
    stop.resolve();
    await running;
  }
}

export async function hostedPreview(
  mode: Mode,
  runId: string,
  connectionString: string,
  directory: string,
  origin: string,
  issuer: { issuer: string; audience: string },
  subject: string,
) {
  const scope = await worldScope(directory);
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 30_000,
    query_timeout: 30_000,
  });
  client.on("error", () => {});
  let changeset: unknown;
  let prior: ReturnType<typeof previewRecord> | undefined;
  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    const { rows } = await client.query<{ request: unknown; snapshot: unknown }>(
      `SELECT request, snapshot FROM clockgrove.authoring_workflows
    WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND run_id=$4 AND request_encoding='canonical-node'`,
      [scope.tenantId, scope.worldId, scope.timelineId, runId],
    );
    if (rows[0]) {
      const saved = decodeCanonicalNode(rows[0].request);
      assert(saved && typeof saved === "object" && "changeset" in saved && saved.changeset);
      changeset = saved.changeset;
      if (mode === "resume") {
        // A previous resume may have committed before its response reached the caller.
        prior = previewRecord(decodeAuthoringWorkflowSnapshot(rows[0].snapshot), runId);
      }
    } else assert.equal(mode, "start");
  } finally {
    await client.end();
  }
  const { TRUSTED_ISSUER_KEYS: keys } = process.env;
  assert(keys);
  const { token } = await mintTestOwnerToken(issuer, subject, keys, 300);
  const owner = { principalId: TEST_OWNER_PRINCIPAL, credential: token };
  return preview(mode, runId, { scope, origin, owner, author: owner }, { changeset, prior });
}
