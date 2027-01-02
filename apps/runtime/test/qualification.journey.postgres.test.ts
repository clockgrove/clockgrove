// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: The fixture owner alone can qualify the composed R2 spill, verified read and
//   corruption refusal without leaving an artifact row.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, onTestFinished, vi } from "vitest";
import { probeHibernation } from "../local/wave5.js";
import { qualifyHyperdrive } from "../src/qualification-hyperdrive.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  untilFact,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

it("counts the server's idle-transaction termination, as Hyperdrive reports it, as the interruption", async () => {
  // Hyperdrive reports the ended session as the next query's error (25P03, or 08006 on staging)
  // rather than closing the client socket.
  const probe = (code: string) =>
    qualifyHyperdrive(
      async (operation) =>
        operation({
          query: async (text: string) => {
            if (text.includes("pg_current_xact_id")) return { rows: [{ xid: "7" }] };
            if (text === "SELECT 1")
              throw Object.assign(new Error("PostgreSQL query failed"), { code });
            if (text.includes("pg_backend_pid")) return { rows: [{ pid: 11, status: "aborted" }] };
            return { rows: [] };
          },
        } as never),
      false,
    );
  await expect(probe("25P03")).resolves.toMatchObject({ interrupted: true });
  await expect(probe("08006")).resolves.toMatchObject({ interrupted: true });
  await expect(probe("42P01")).rejects.toThrow("PostgreSQL query failed");
});

it("restricts fixture probes, refuses a corrupted R2 spill before rollback, fences the superseded route after eviction and observes native service delivery", async () => {
  if (!isNativeWorldOwnerChild()) {
    return runNativeWorldOwnerProcess(
      "apps/runtime/test/qualification.journey.postgres.test.ts",
      "fixture/reference",
      { queues: true },
    );
  }
  const traces: string[] = [];
  const collector = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/traces") {
      response.writeHead(404).end();
      return;
    }
    let body = "";
    for await (const chunk of request.setEncoding("utf8")) body += chunk;
    traces.push(body);
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((ready) => collector.listen(0, "127.0.0.1", ready));
  onTestFinished(() => {
    collector.close();
    vi.unstubAllEnvs();
  });
  vi.stubEnv(
    "TELEMETRY_OTLP_ENDPOINT",
    `http://127.0.0.1:${(collector.address() as AddressInfo).port}`,
  );
  vi.stubEnv("TELEMETRY_OTLP_HEADERS", undefined);
  await withNativeWorldOwner(async (owner) => {
    const candidate = "a".repeat(40);
    const probe = async (path: string, sha = candidate) => {
      const response = await owner.fetch(
        new Request(new URL(`/v1/runtime/qualification/${path}`, await owner.origin()), {
          method: "POST",
          headers: {
            authorization: `Bearer ${await owner.token("local-reader-session")}`,
            "content-type": "application/json",
            "x-qualification-candidate": sha,
          },
          body: JSON.stringify(owner.scope),
        }),
      );
      return { status: response.status, body: await response.json() };
    };
    const wave3 = (path: string, sha = candidate) => probe(`wave3/${path}`, sha);
    expect(await probe("wave8/demo")).toEqual({
      status: 403,
      body: { error: "qualification_refused" },
    });
    const routes = (phase: "start" | "finish", sha = candidate, probe = "routes") =>
      wave3(`${probe}/${phase}`, sha);
    expect((await wave3("load/hotSpace")).status).toBe(403);
    expect((await wave3("load/catchUpStorm")).status).toBe(403);
    expect(await wave3("services")).toEqual({
      status: 403,
      body: { error: "qualification_refused" },
    });
    expect(await routes("start")).toEqual({
      status: 403,
      body: { error: "qualification_refused" },
    });
    expect((await routes("start", candidate, "deployment")).status).toBe(403);
    const endpoint = "/v1/runtime/qualification/wave2";
    expect((await owner.request(endpoint, owner.scope)).status).toBe(403);
    await owner.sql(
      "UPDATE clockgrove.world_memberships SET grants = array_append(grants, 'runtime:world-operate') WHERE principal_id = 'principal-runtime'",
    );
    expect((await owner.request(endpoint, owner.scope, "outsider-session-token")).status).toBe(403);
    expect(await owner.request(endpoint, owner.scope)).toEqual({
      status: 200,
      body: { byteLength: 131073, verified: true, corruption: "hash" },
    });
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.artifact_references WHERE artifact_id LIKE 'qualification-wave2-%'",
      ),
    ).toBe("0");
    // The owner-placement comparison creates an owner either way, and measures the Worker itself.
    const timings = {
      databaseRoundTripMs: expect.any(Number),
      databaseThreeStatementMs: expect.any(Number),
    };
    for (const way of ["worker", "hint"])
      expect(await probe(`owner-placement/${way}`)).toEqual({
        status: 200,
        body: { colo: "SEA", ...timings },
      });
    expect(await probe("owner-placement/caller")).toEqual({
      status: 200,
      body: timings,
    });
    const failed = { status: 500, body: { error: "qualification_failed" } };
    expect(await wave3("services", "invalid")).toEqual(failed);
    expect(await probe("wave8/demo", "invalid")).toEqual(failed);
    expect(await probe("wave8/demo")).toEqual({
      status: 200,
      body: {
        candidate,
        version: "hosted only",
        status: "hosted only",
        alias: "keeper.conversation",
        gateway: "vercel-ai-gateway",
        model: "anthropic/claude-opus-5.5",
        calls: 0,
      },
    });
    const state = () =>
      owner.sql("SELECT revision::text || '|' || state_hash FROM clockgrove.partition_states");
    const original = await state();
    let loadObject: string | undefined;
    // The alarm drains one due deadline in two minutes. Only manual advance adds a lazy settlement.
    for (const [load, commands, clients] of [
      ["hotSpace", 1, 4],
      ["catchUpStorm", 1, 1],
    ] as const) {
      expect(await wave3(`load/${load}`, "invalid")).toEqual(failed);
      const results = await Promise.all(
        Array.from({ length: clients }, () => wave3(`load/${load}`)),
      );
      let maxDepth = 0;
      for (const result of results) {
        const { objectId, depth } = result.body as { objectId: string; depth: number };
        loadObject ??= objectId;
        expect(loadObject).toMatch(/^[a-f0-9]{64}$/u);
        if (load === "hotSpace") maxDepth = Math.max(maxDepth, depth);
        expect(result).toEqual({
          status: 200,
          body: {
            candidate,
            version: "hosted only",
            load,
            commands,
            objectId: loadObject,
            ...(load === "hotSpace" ? { depth } : {}),
          },
        });
      }
      if (load === "hotSpace") expect(maxDepth).toBeGreaterThan(1);
      expect(await state()).toBe(original);
    }
    await owner.sql(
      `UPDATE clockgrove.world_memberships
       SET grants = ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-observe', 'runtime:world-inspect']))
       WHERE principal_id = 'principal-runtime'`,
    );
    expect(
      await probeHibernation(
        { origin: await owner.origin(), scope: owner.scope, token: await owner.token() },
        { version: "local", evict: owner.hibernateSpace },
      ),
    ).toBe(original.split("|")[0]);
    const services = await wave3("services");
    expect(services).toEqual({
      status: 200,
      body: {
        candidate,
        version: "hosted only",
        hyperdrive: { latencyMs: expect.any(Number), poolReuse: "hosted only", interrupted: true },
        alarm: "delivered",
        queue: { attempts: 2, delayed: true, dlq: "sent" },
        trace: "exported",
      },
    });
    expect(
      (services.body as { hyperdrive: { latencyMs: number } }).hyperdrive.latencyMs,
    ).toBeGreaterThanOrEqual(0);
    let dlq: unknown;
    await untilFact(
      async () => {
        const response = await owner.request("/dispatches/dlq", {});
        expect(response.status).toBe(200);
        dlq = response.body;
        return Array.isArray(dlq) && dlq.length > 0;
      },
      20_000,
      500,
    );
    expect(dlq).toEqual([
      {
        attempts: 1,
        body: {
          probe: "qualification-wave3-services",
          version: "hosted only",
          traceparent: expect.stringMatching(/^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/u),
        },
      },
    ]);
    const [, traceId, parentSpanId] = (
      dlq as [{ body: { traceparent: string } }]
    )[0].body.traceparent.split("-");
    const span = {
      name: "qualification-wave3-services",
      kind: 5,
      traceId,
      parentSpanId,
      spanId: expect.stringMatching(/^[a-f0-9]{16}$/u),
    };
    const engineSpans: unknown[] = [];
    const probes: unknown[] = [];
    for (const body of traces) {
      const envelope = JSON.parse(body);
      const resources = envelope.resourceSpans;
      const scopes = resources[0].scopeSpans;
      const group = scopes[0];
      if (
        resources.length === 1 &&
        scopes.length === 1 &&
        group.scope.name === "clockgrove.engine" &&
        group.spans.length === 1
      ) {
        engineSpans.push(group.spans[0]);
      } else {
        probes.push(envelope);
      }
    }
    expect(engineSpans).toContainEqual(
      expect.objectContaining({ name: "clockgrove.request", kind: 2 }),
    );
    expect(probes).toMatchObject([{ resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] }]);
    expect(await routes("finish")).toEqual(failed);
    const before = await routes("start");
    expect(before).toMatchObject({
      status: 200,
      body: {
        current: {
          route: expect.stringMatching(/^v1-space-[a-f0-9]{64}$/u),
          guard: "current",
          version: "hosted only",
          checkpoint: { candidate, nonce: expect.any(String) },
        },
        superseded: { route: expect.stringMatching(/^v0-space-[a-f0-9]{64}$/u), guard: "refused" },
        locationHint: "wnam",
      },
    });
    const saved = before.body as {
      current: { instance: string; checkpoint: unknown };
      superseded: { checkpoint: unknown };
    };
    expect(await routes("finish")).toEqual(failed);
    await owner.hibernateSpace();
    expect(await routes("finish", "b".repeat(40))).toEqual(failed);
    const after = await routes("finish");
    expect(after).toMatchObject({
      status: 200,
      body: {
        current: {
          guard: "current",
          version: "hosted only",
          colo: "hosted only",
          instance: expect.any(String),
          checkpoint: saved.current.checkpoint,
        },
        superseded: { guard: "refused", checkpoint: saved.superseded.checkpoint },
      },
    });
    expect(after.body).not.toMatchObject({ current: { instance: saved.current.instance } });

    // SpaceDO eviction alone leaves Miniflare's original Workflow invocation alive.
    expect((await routes("start", candidate, "deployment")).status).toBe(200);
    await owner.hibernateSpace();
    expect(await routes("finish", candidate, "deployment")).toEqual(failed);

    const deployment = await routes("start", candidate, "deployment");
    expect(deployment).toEqual({
      status: 200,
      body: { candidate, nonce: expect.any(String), version: "hosted only", workflow: "waiting" },
    });
    expect(await routes("finish", candidate, "deployment")).toEqual(failed);
    await owner.hibernateSpace();
    expect(await owner.request("/qualification/restart-wait", deployment.body)).toEqual({
      status: 200,
      body: { restarted: true },
    });
    expect(await routes("finish", candidate, "deployment")).toEqual({
      status: 200,
      body: {
        candidate,
        nonce: (deployment.body as { nonce: string }).nonce,
        version: "hosted only",
        workflow: "replayed",
      },
    });
  });
});
