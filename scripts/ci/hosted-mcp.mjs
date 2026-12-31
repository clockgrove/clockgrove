import assert from "node:assert/strict";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { readWorld, readWorldEnvironment } from "../world/repository.mjs";
import { root } from "./evidence.mjs";

const fixture = path.join(root, "worlds/fixture");
// Match the Wave 5 finish probe and leave time for cleanup before the owner token expires.
const sessionMs = 5 * 60_000;
const actorId = "beacon.master";
const configurationId = "wave5-mcp";

class ActivationConflict extends Error {}
/** A recorded lookup that differs from one succeeded read; its message names only kinds, statuses and codes. */
export class LookupMismatch extends Error {}

async function research(post, cleanup, scope, capability, stage, edgeLookup) {
  const causalRoot = crypto.randomUUID();
  const query = edgeLookup ? `edge-location:${causalRoot}` : "cedar";
  const action = (route, fields) => post(route, { version: 1, ...scope, ...fields });
  const activation = (route, fields) =>
    post(`activations/${route}`, { version: 1, scope, actorId, ...fields });
  const { policy } = await activation("inspect");
  const previous = { allowModel: policy.allowModel, modelBudget: policy.modelBudget };
  // Keep the heartbeat budget of worlds/fixture/reference/local-scenarios/research.json.
  const allowance = { allowModel: true, modelBudget: 10 };
  const { sessionId } = await action("conversations/create", { actorId });
  // As in reference/local-scenarios/research.json, member Talk lacks the tool grant.
  // One explicit wake carries the installing owner's authority. No recurring alarm.
  const configuration = {
    id: configurationId,
    sessionId,
    kind: "heartbeat",
    nextWakeAt: null,
    intervalMs: null,
    input: `fixture:use ${capability} ${JSON.stringify({ query })}`,
    priority: 1,
    enabled: true,
    compiledRoutine: "escalate",
  };
  // A lost response can follow a committed write. Only a definite refusal rules it out.
  let restore = true;
  try {
    try {
      await activation("configure", {
        configuration,
        policy: { ...allowance, exclusive: previous },
      });
    } catch (error) {
      if (error instanceof ActivationConflict) restore = false;
      throw error;
    }
    const wake = await activation("wake", {
      wake: {
        configurationId,
        causalRoot,
        reason: { kind: "heartbeat", heartbeatId: configurationId },
        evidence: "wave5-mcp",
      },
    });
    assert.equal(wake.causalRoot, causalRoot);
    assert.equal(wake.input, configuration.input);
    assert(["pending", "completed"].includes(wake.status));
    const turn = { sessionId: wake.sessionId, messageId: wake.messageId };
    stage("turn");
    // Match the scenario poll interval (local/scenario.ts) and research journey deadline.
    const signal = AbortSignal.timeout(60_000);
    while (true) {
      const { phase } = await action("turns/status", turn);
      if (phase === "completed") break;
      assert(!["failed", "cancelled", "rejected", "abandoned"].includes(phase));
      await delay(250, undefined, { signal });
    }
    stage("recorded lookup");
    const { runs } = await action("runs/inspect", turn);
    const steps = runs
      .filter(
        (run) =>
          run.sessionId === turn.sessionId &&
          run.inputMessageId === turn.messageId &&
          run.actorId === actorId,
      )
      .flatMap((run) => run.steps);
    const calls = steps.filter((step) => step.kind === "tool_execution");
    const [call] = calls;
    if (
      calls.length !== 1 ||
      call.tool !== capability ||
      call.status !== "succeeded" ||
      call.outcomeCode !== "ok" ||
      call.toolEvidence?.status !== "succeeded" ||
      !call.toolEvidence.resultArtifactId
    )
      throw new LookupMismatch(
        JSON.stringify({
          runs: runs.length,
          steps: steps.map(({ kind, status, outcomeCode }) => ({ kind, status, outcomeCode })),
          ...(call && {
            pinnedTool: call.tool === capability,
            evidence: call.toolEvidence?.status ?? null,
            resultArtifact: Boolean(call.toolEvidence?.resultArtifactId),
          }),
        }),
      );
    const { callId, grantId, resultArtifactId, queueLatencyMs } = call.toolEvidence;
    return {
      ...(edgeLookup && { edgeLocation: edgeLookup(call.output, resultArtifactId, query) }),
      actorId,
      causalRoot,
      callId,
      grantId,
      resultArtifactId,
      queueLatencyMs,
      calls: calls.length,
      costMicrousd: call.costMicrousd,
      recordedAt: call.startedAt,
    };
  } finally {
    try {
      if (restore) {
        await cleanup("activations/configure", {
          version: 1,
          scope,
          actorId,
          configuration: { ...configuration, enabled: false },
          policy: { ...previous, exclusive: { ...allowance, remove: true } },
        });
      }
    } finally {
      const result = await cleanup("conversations/delete", { version: 1, ...scope, sessionId });
      assert.equal(result.deleted, true);
    }
  }
}

async function probe({ origin, scope, token, url, hosted, stage, edgeLookup }) {
  // Reserve the final minute of the Wave 5 owner session for cleanup.
  const deadline = AbortSignal.timeout(sessionMs - 60_000);
  // Three sequential cleanup requests get one MCP_HTTP_LIMITS request window each.
  const cleanup = (route, body) => post(route, body, AbortSignal.timeout(15_000));
  async function post(route, body, signal = deadline) {
    const response = await fetch(new URL(`/v1/runtime/${route}`, origin), {
      method: "POST",
      redirect: "error",
      signal,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (route === "activations/configure" && response.status === 409)
      throw new ActivationConflict();
    assert.equal(response.status, 200);
    if (hosted && route === "mcp/list")
      assert.equal(response.headers.get("X-Clockgrove-MCP-Strictly-Public"), "true");
    return response.json();
  }
  const installationId = crypto.randomUUID();
  const mcp = (route, fields) =>
    post(`mcp/${route}`, {
      ...scope,
      commandId: crypto.randomUUID(),
      installationId,
      ...fields,
    });
  stage("public routing");
  await mcp("list");
  // The same-zone fixture has its own Worker. Only a public fetch can reach its
  // anonymous route through the guarded staging adapter, with no origin override.
  try {
    await mcp("connect", { url });
    stage("discovery");
    const { installations } = await mcp("list");
    const installed = installations.find((row) => row.installation_id === installationId);
    assert.equal(installed.url, url);
    assert.equal(installed.status, "active");
    const { candidates, protocolVersion } = installed.snapshot;
    assert.equal(protocolVersion, "2025-11-25");
    assert.equal(candidates.length, 1);
    const [tool] = candidates;
    assert.equal(tool.kind, "tool");
    assert.equal(tool.id, "lookup");
    const pin = { candidateId: tool.id, schemaHash: tool.schemaHash, protocolVersion };
    stage("review and binding");
    await mcp("review", { ...pin, effectClass: "read", enabled: true });
    // The fixture research scenario's single-read allowance.
    const constraints = { callsPerTurn: 1, effectClasses: ["read"], budgetMicrousd: 250000 };
    await mcp("bind", {
      binding: {
        ...pin,
        installationId,
        bindingId: configurationId,
        scopeType: "actor",
        scopeId: actorId,
        effect: "allow",
        enabled: true,
        constraints,
      },
    });
    stage("activation");
    const clock = async () => {
      const { clock } = await post("world-status", { version: 1, ...scope });
      assert.match(clock.simulationTime, /^\d+$/u);
      return { wallTime: new Date().toISOString(), simulationMs: clock.simulationTime };
    };
    const before = edgeLookup ? await clock() : undefined;
    const lookup = await research(
      post,
      cleanup,
      scope,
      `mcp:${installationId}:lookup:${protocolVersion}:${tool.schemaHash}`,
      stage,
      edgeLookup,
    );
    const after = edgeLookup ? await clock() : undefined;
    return { source: url, pin, constraints, before, after, ...lookup };
  } finally {
    await cleanup("mcp/revoke", { ...scope, commandId: crypto.randomUUID(), installationId });
  }
}

async function local(options) {
  const { runLocalWorld } = await import("../../apps/runtime/local/world.ts");
  const ready = Promise.withResolvers();
  const stop = Promise.withResolvers();
  const running = runLocalWorld(
    { pack: fixture, port: 0, requestsPerMinute: 10_000, sessionMs },
    ready.resolve,
    stop.promise,
  );
  try {
    const world = await Promise.race([
      ready.promise,
      running.then(() => {
        throw new Error("local world stopped");
      }),
    ]);
    return await probe({
      ...options,
      origin: world.origin,
      scope: world.scope,
      token: world.owner.credential,
      url: world.mcp.anonymous,
      hosted: false,
    });
  } finally {
    stop.resolve();
    await running;
  }
}

async function staging(options) {
  assert.equal(path.resolve(process.env.CLOCKGROVE_CLOUD_WORLD), fixture);
  const { mintTestOwnerToken } = await import("../../apps/runtime/local/hosted-fixture.ts");
  const { worldScope } = await import("../../apps/runtime/local/world-pack.ts");
  const world = await readWorld(fixture);
  const { config } = await readWorldEnvironment(world, "staging");
  assert.equal(config.domains.runtime, "staging.clockgrove.dev");
  const { testOwner, trustedIssuers } = config.authentication;
  const issuer = trustedIssuers.find((entry) => entry.issuer === testOwner.issuer);
  const { token } = await mintTestOwnerToken(
    issuer,
    testOwner.subject,
    process.env.TRUSTED_ISSUER_KEYS,
    sessionMs / 1000,
  );
  return await probe({
    ...options,
    origin: `https://${config.domains.runtime}`,
    scope: await worldScope(world.directory),
    token,
    url: "https://mcp-staging.clockgrove.dev/anonymous",
    hosted: true,
  });
}

export async function governedLookup({ stage = () => {}, edgeLookup } = {}) {
  const target = process.env.CLOCKGROVE_CLOUD_ENVIRONMENT;
  assert(target === undefined || target === "staging");
  await import("../../packages/simulator/cli/typescript-hooks.mjs");
  const run = target === undefined ? local : staging;
  return run({ stage, edgeLookup });
}
