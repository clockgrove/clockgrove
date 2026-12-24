import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { CURVE, LIMITS, measureBusyPlace } from "../../scripts/ci/busy-place.mjs";
import {
  cloudflareAnalytics,
  neonConsumption,
  PERMISSIONS,
  postgresStatistics,
  runtimePoints,
} from "../../scripts/ci/busy-place-meters.mjs";

/** Virtual time: the earliest sleeper wakes once every runnable task has settled. */
function virtualClock() {
  let now = Date.parse("2026-12-23T00:00:00Z");
  let sequence = 0;
  let pumping = false;
  const timers = [];
  const step = () => {
    if (timers.length === 0) {
      pumping = false;
      return;
    }
    timers.sort((a, b) => a.at - b.at || a.sequence - b.sequence);
    const timer = timers.shift();
    now = Math.max(now, timer.at);
    timer.resolve();
    setImmediate(step);
  };
  return {
    now: () => now,
    sleep: (ms, signal) =>
      new Promise((resolve) => {
        const timer = { at: now + ms, sequence: sequence++, resolve };
        timers.push(timer);
        // An aborted sleep never wakes, as the real clock's.
        signal?.addEventListener("abort", () => timers.splice(timers.indexOf(timer) >>> 0, 1), {
          once: true,
        });
        if (!pumping) {
          pumping = true;
          setImmediate(step);
        }
      }),
  };
}

/** One world whose single lane serves an act in `serviceMs`, so a client waits behind the others. */
function memoryWorld(
  clock,
  {
    packId = "clockgrove.disposable.r1-1",
    serviceMs = 40,
    failAt,
    refuseFrom,
    markerFails,
    answersWithinMs = Infinity,
  } = {},
) {
  const calls = { acts: 0, probes: 0, cleanUps: 0 };
  let laneFreeAt = 0;
  const port = {
    marker: async () => {
      if (markerFails) throw new Error("connection terminated unexpectedly");
      return { packId, worldId: "worldid_disposable" };
    },
    placement: async () => ({
      owner: { requestedHint: "wnam", colo: "SEA" },
      database: { region: "aws-us-west-2" },
    }),
    probe: async () => {
      calls.probes++;
      await clock.sleep(30);
    },
    act: async () => {
      calls.acts++;
      if (calls.acts === failAt) throw new Error("socket hang up");
      if (refuseFrom !== undefined && calls.acts >= refuseFrom)
        return { status: 429, code: "rate_limited" };
      laneFreeAt = Math.max(clock.now(), laneFreeAt) + serviceMs;
      const waitMs = laneFreeAt - clock.now();
      await clock.sleep(Math.min(waitMs, answersWithinMs));
      if (waitMs > answersWithinMs) return {};
      return { status: 200, code: "" };
    },
    cleanUp: async () => {
      calls.cleanUps++;
    },
  };
  return { calls, port };
}

const response = (status, body) => ({ ok: status === 200, status, json: async () => body });

/** Recorded provider answers; `ownerDbMs` is the owner's median `lock_wait_ms`. */
function providers({ ownerDbMs = 2, neonStatus = 200 } = {}) {
  const urls = [];
  const request = async (url) => {
    urls.push(url);
    if (url.includes("/durable_objects/namespaces"))
      return response(200, {
        result: [
          { id: "ours", script: "runtime" },
          { id: "theirs", script: "other" },
        ],
      });
    if (url.endsWith("/graphql"))
      return response(200, {
        data: {
          viewer: {
            accounts: [
              {
                workersInvocationsAdaptive: [{ sum: { requests: 1003 } }],
                durableObjectsInvocationsAdaptiveGroups: [{ sum: { requests: 1000 } }],
                durableObjectsPeriodicGroups: [
                  { sum: { activeTime: 45_000_000, rowsWritten: 4000 } },
                ],
              },
            ],
          },
        },
      });
    if (url.endsWith("/analytics_engine/sql"))
      return response(200, {
        data: [
          {
            name: "mailbox_service_ms",
            label: "command",
            points: "50",
            value: "2000",
            p50: "38",
            p95: "52",
          },
          {
            name: "activation_db_transactions",
            label: "command",
            points: "50",
            value: "50",
            count: "350",
          },
          {
            name: "lock_wait_ms",
            label: "world",
            points: "50",
            value: "100",
            p50: String(ownerDbMs),
          },
          { name: "alarm_batch_ms", label: "drained", points: "4", value: "40", count: "4" },
          // Two alarms asked for a catch-up; one launch failed, so one Workflow ran.
          { name: "alarm_batch_ms", label: "catch-up", points: "2", value: "600", count: "2" },
          { name: "catch_up_starts", label: "workflow", points: "1", value: "1", count: "0" },
          { name: "catch_up_step_ms", label: "continue", points: "2", value: "900", count: "4" },
          { name: "catch_up_step_ms", label: "complete", points: "1", value: "400", count: "2" },
        ],
      });
    if (url.includes("/projects?search="))
      return response(200, {
        projects: [{ id: "project-1", name: "staging-db", region_id: "aws-us-west-2" }],
      });
    if (url.includes("/consumption_history/projects"))
      return response(neonStatus, {
        projects: [
          {
            project_id: "project-1",
            periods: [
              {
                consumption: [
                  {
                    active_time_seconds: 3600,
                    compute_time_seconds: 900,
                    written_data_bytes: 1_048_576,
                  },
                ],
              },
            ],
          },
        ],
      });
    return response(404, {});
  };
  let reading = 0;
  const query = async () => {
    reading++;
    return [
      { transactions: 1000 * reading, rows_written: 3000 * reading, active_ms: 500 * reading },
    ];
  };
  const cloudflare = { request, token: "t", account: "a" };
  return {
    urls,
    meters: {
      lane: runtimePoints({ ...cloudflare, dataset: "metrics", worldId: "worldid_disposable" }),
      providers: [
        cloudflareAnalytics({ ...cloudflare, script: "runtime" }),
        neonConsumption({ request, key: "k", project: "staging-db" }),
        postgresStatistics({ query }),
      ],
    },
  };
}

const limits = { ...LIMITS, pointMs: 2_000 };

describe("the providers' meters (issue 1967)", () => {
  const window = { from: "2026-12-23T00:00:00.000Z", to: "2026-12-23T01:00:00.000Z" };
  it("leaves out a figure no provider row reports, and keeps a measured zero", async () => {
    const answer = (body) => async (url) =>
      url.includes("/projects?search=")
        ? response(200, { projects: [{ id: "project-1", name: "staging-db" }] })
        : response(200, body);
    const missing = await neonConsumption({
      request: answer({ projects: [{ project_id: "other", periods: [] }] }),
      key: "k",
      project: "staging-db",
    }).read(window);
    expect(missing.figures).toEqual({});
    expect(missing.leftOut.map((entry) => entry.figure)).toEqual([
      "activeSeconds",
      "computeSeconds",
      "writtenBytes",
    ]);
    const zero = await neonConsumption({
      request: answer({
        projects: [
          {
            project_id: "project-1",
            periods: [
              {
                consumption: [
                  { active_time_seconds: 0, compute_time_seconds: 0, written_data_bytes: 0 },
                ],
              },
            ],
          },
        ],
      }),
      key: "k",
      project: "staging-db",
    }).read(window);
    expect(zero.figures).toEqual({ activeSeconds: 0, computeSeconds: 0, writtenBytes: 0 });
    expect(zero.leftOut).toEqual([]);

    const empty = await cloudflareAnalytics({
      request: async (url) =>
        response(200, {
          ...(url.includes("/namespaces") && { result: [{ id: "ours", script: "runtime" }] }),
          data: {
            viewer: {
              accounts: [
                {
                  workersInvocationsAdaptive: [{ sum: { requests: 0 } }],
                  durableObjectsInvocationsAdaptiveGroups: [],
                  durableObjectsPeriodicGroups: [],
                },
              ],
            },
          },
        }),
      token: "t",
      account: "a",
      script: "runtime",
    }).read(window);
    expect(empty.figures).toEqual({ workerRequests: 0 });
    expect(empty.leftOut.map((entry) => entry.figure)).toEqual([
      "objectRequests",
      "awakeMs",
      "objectRowsWritten",
    ]);
  });
});

describe("Cloudflare's awake time (issue 2022)", () => {
  it("asks by the Worker's own namespaces, and a refused dataset leaves the others in", async () => {
    const asked = [];
    const request = async (url, init) => {
      if (url.includes("/durable_objects/namespaces"))
        return response(200, {
          result: [
            { id: "ours", script: "runtime" },
            { id: "theirs", script: "other" },
          ],
        });
      const { query, variables } = JSON.parse(init.body);
      asked.push(variables);
      if (query.includes("durableObjectsPeriodicGroups"))
        return response(200, { errors: [{ message: "unknown arg" }] });
      const rows = [{ sum: { requests: 3 } }];
      const account = {
        workersInvocationsAdaptive: rows,
        durableObjectsInvocationsAdaptiveGroups: rows,
      };
      return response(200, { data: { viewer: { accounts: [account] } } });
    };
    const read = await cloudflareAnalytics({
      request,
      token: "t",
      account: "a",
      script: "runtime",
    }).read({ from: "2026-12-23T00:00:00.000Z", to: "2026-12-23T01:00:00.000Z" });
    expect(asked.find((variables) => variables.namespaces)?.namespaces).toEqual(["ours"]);
    expect(read.figures).toEqual({ workerRequests: 3, objectRequests: 3 });
    expect(read.leftOut).toEqual([
      { figure: "awakeMs", reason: "unknown arg" },
      { figure: "objectRowsWritten", reason: "unknown arg" },
    ]);
  });
});

describe("the owner's own placement (issue 1967)", () => {
  it("asks the world's own SpaceDO where it runs", async () => {
    const { qualifyPlacement } = await import("../../apps/runtime/src/qualification.ts");
    const { runtimeRouteName } = await import("../../apps/runtime/src/routing.ts");
    const scope = {
      tenantId: "tenant-a",
      worldId: "world-a",
      timelineId: "timeline-a",
      spaceId: "space-a",
    };
    const asked = [];
    const owner = { scope, context: {} };
    const observed = await qualifyPlacement(owner, (name) => ({
      qualificationPlacement: async () => {
        asked.push(name);
        return { route: name, colo: "SEA" };
      },
    }));
    const route = await runtimeRouteName("space", scope);
    expect(observed).toEqual({ route, colo: "SEA" });
    expect(asked).toEqual([route]);
    await expect(
      qualifyPlacement(owner, () => ({
        qualificationPlacement: async () => ({ route: "v1-space-other", colo: "SEA" }),
      })),
    ).rejects.toThrow(/route/u);
  });
});

describe("the busy-place measurement of a deployed world (issue 1967)", () => {
  it("drives the curve from 1 to 96 clients and records each point, the round trip and the placement", async () => {
    const clock = virtualClock();
    const { port } = memoryWorld(clock);
    const record = await measureBusyPlace({
      world: port,
      meters: providers().meters,
      clock,
      limits,
    });
    expect(record.status).toBe("passed");
    expect(record.curve.map((point) => point.clients)).toEqual(CURVE);
    expect(CURVE.at(-1)).toBe(96);
    for (const point of record.curve) {
      expect(point.actsPerSecond).toBeCloseTo(25, 0);
      expect(point.waitMs.p50).toBeGreaterThan(0);
      expect(point.laneMs).toEqual({ mean: 40, p50: 38, p95: 52 });
      expect(point.dbRoundTripsPerAct).toBe(7);
      expect(point.catchUps).toEqual({ started: 1, steps: 3 });
    }
    // One lane: a client waits behind every other client.
    expect(record.curve.at(-1).waitMs.p50).toBeGreaterThan(record.curve[0].waitMs.p50 * 50);
    expect(record.roundTrip).toMatchObject({ samples: 10, p50: 30 });
    expect(record.placement).toEqual({
      owner: { requestedHint: "wnam", colo: "SEA" },
      database: { region: "aws-us-west-2" },
      ownerDbRoundTripMs: 2,
      verdict: "near",
    });
  });

  it("tells a badly placed owner apart from a slow one", async () => {
    const clock = virtualClock();
    const { port } = memoryWorld(clock);
    const meters = providers({ ownerDbMs: 70 }).meters;
    const record = await measureBusyPlace({ world: port, meters, clock, limits, curve: [1] });
    expect(record.placement).toMatchObject({ ownerDbRoundTripMs: 70, verdict: "far" });
  });

  it("reads each provider's meters for 1,000 acts and for an hour asleep, leaving out what a provider refuses", async () => {
    const clock = virtualClock();
    const { port } = memoryWorld(clock);
    const { meters } = providers({ neonStatus: 403 });
    const record = await measureBusyPlace({ world: port, meters, clock, limits, curve: [1] });
    const { thousandActs, asleep } = record.windows;
    expect(thousandActs.acts).toBe(1000);
    expect(Date.parse(asleep.to) - Date.parse(asleep.from)).toBe(3_600_000);
    for (const window of [thousandActs, asleep]) {
      expect(window.providers.cloudflare.figures).toEqual({
        workerRequests: 1003,
        objectRequests: 1000,
        awakeMs: 45_000,
        objectRowsWritten: 4000,
      });
      expect(window.providers.postgres.figures).toEqual({
        transactions: 1000,
        rowsWritten: 3000,
        databaseMs: 500,
      });
      expect(window.providers.neon.figures).toEqual({});
      expect(window.providers.neon.leftOut).toContainEqual({
        figure: "computeSeconds",
        reason: "HTTP 403",
        permission: PERMISSIONS.neonConsumption,
      });
      expect(window.providers.neon.covers.granularity).toBe("hourly");
    }
    const other = virtualClock();
    const allowed = await measureBusyPlace({
      world: memoryWorld(other).port,
      meters: providers().meters,
      clock: other,
      limits,
      curve: [1],
    });
    expect(allowed.windows.asleep.providers.neon.figures).toEqual({
      activeSeconds: 3600,
      computeSeconds: 900,
      writtenBytes: 1_048_576,
    });
  });

  it("stops at the act limit and the time limit, and cleans up its world", async () => {
    const clock = virtualClock();
    const acts = memoryWorld(clock);
    const capped = { ...limits, acts: 100 };
    const record = await measureBusyPlace({
      world: acts.port,
      meters: providers().meters,
      clock,
      limits: capped,
    });
    expect(record).toMatchObject({ status: "limit", acts: 100, cleanedUp: true });
    expect(acts.calls).toMatchObject({ acts: 100, cleanUps: 1 });

    const timed = virtualClock();
    const time = memoryWorld(timed);
    const started = timed.now();
    const short = { ...limits, wallMs: 5_000 };
    const late = await measureBusyPlace({
      world: time.port,
      meters: providers().meters,
      clock: timed,
      limits: short,
    });
    expect(late).toMatchObject({ status: "limit", cleanedUp: true });
    expect(late.reason).toMatch(/time limit/u);
    // Acts stop at the clean-up's reserve; the ones still in the lane end inside it.
    expect(timed.now() - started).toBeLessThanOrEqual(5_000);
  });

  it("ends by its deadline, clean-up included, when the meters are slow to answer", async () => {
    const clock = virtualClock();
    const { port } = memoryWorld(clock);
    const { meters } = providers();
    const slow = (meter) => ({
      ...meter,
      read: async (...args) => {
        await clock.sleep(20_000);
        return meter.read(...args);
      },
    });
    const started = clock.now();
    const tight = { ...limits, wallMs: 70 * 60_000, readsMs: 60_000, cleanUpMs: 60_000 };
    const record = await measureBusyPlace({
      world: port,
      meters: { lane: slow(meters.lane), providers: meters.providers.map(slow) },
      clock,
      limits: tight,
    });
    expect(record).toMatchObject({ status: "passed", cleanedUp: true });
    expect(clock.now() - started).toBeLessThanOrEqual(tight.wallMs);
    expect(JSON.stringify(record.windows)).toMatch(/time limit/u);

    // The reading that opens the hour asleep takes four minutes: the hour no longer fits.
    const late = virtualClock();
    const delayed = memoryWorld(late);
    const lateMeters = providers().meters;
    let marks = 0;
    const postgres = lateMeters.providers[2];
    lateMeters.providers[2] = {
      ...postgres,
      mark: async () => {
        if (++marks === 2) await late.sleep(4 * 60_000);
        return postgres.mark();
      },
    };
    const lateStart = late.now();
    const skipped = await measureBusyPlace({
      world: delayed.port,
      meters: lateMeters,
      clock: late,
      limits: tight,
    });
    expect(late.now() - lateStart).toBeLessThanOrEqual(tight.wallMs);
    expect(skipped).toMatchObject({ status: "incomplete", cleanedUp: true });
    expect(delayed.calls.cleanUps).toBe(1);
    expect(skipped.windows.asleep).toEqual({
      measured: false,
      reason: `it no longer fits within the time limit ${tight.wallMs} ms`,
    });
    expect(skipped.reason).toMatch(/hour asleep was not measured/u);
    expect(skipped.windows.thousandActs.committed).toBe(1000);
  });

  it("keeps every curve point within the act limit when the world answers fast", async () => {
    const clock = virtualClock();
    const { port } = memoryWorld(clock, { serviceMs: 35 });
    const record = await measureBusyPlace({
      world: port,
      meters: providers().meters,
      clock,
      limits: LIMITS,
    });
    expect(record.status).toBe("passed");
    expect(record.curve.map((point) => point.clients)).toEqual(CURVE);
    expect(record.curve.every((point) => point.acts > 0)).toBe(true);
    expect(record.windows.thousandActs.committed).toBe(1000);
    expect(record.acts).toBeLessThanOrEqual(LIMITS.acts);
  });

  it("records acts a slow world leaves unanswered, adds no more clients and goes on", async () => {
    const clock = virtualClock();
    const { port } = memoryWorld(clock, { serviceMs: 700, answersWithinMs: 30_000 });
    const record = await measureBusyPlace({
      world: port,
      meters: providers().meters,
      clock,
      limits: LIMITS,
    });
    expect(record.status).toBe("passed");
    expect(record.curve.map((point) => point.clients)).toEqual([1, 2, 4, 8, 16, 32, 48]);
    expect(record.curve.at(-1).answers.unanswered).toBeGreaterThan(0);
    expect(record.windows.thousandActs.committed).toBe(1000);
  });

  it("stops a slow world's metered acts while the hour asleep still fits, and measures that hour", async () => {
    const clock = virtualClock();
    const { port } = memoryWorld(clock, { serviceMs: 2_500, answersWithinMs: 30_000 });
    const record = await measureBusyPlace({
      world: port,
      meters: providers().meters,
      clock,
      limits: LIMITS,
    });
    expect(record).toMatchObject({ status: "incomplete", cleanedUp: true });
    expect(record.windows.thousandActs.committed).toBeGreaterThan(100);
    expect(record.windows.thousandActs.committed).toBeLessThan(1000);
    expect(record.windows.asleep.measured).not.toBe(false);
    expect(record.reason).not.toMatch(/asleep/u);
  });

  it("counts only committed acts toward the 1,000 and marks a short window incomplete", async () => {
    const clock = virtualClock();
    const { port } = memoryWorld(clock, { refuseFrom: 60 });
    const record = await measureBusyPlace({
      world: port,
      meters: providers().meters,
      clock,
      limits,
      curve: [1],
    });
    expect(record.status).toBe("incomplete");
    // The world throttles every act from its 60th: the curve's 50 and nine of the window commit.
    expect(record.windows.thousandActs).toMatchObject({ complete: false, committed: 9 });
    expect(record.windows.thousandActs.acts).toBe(LIMITS.meteredAttempts);
  });

  it("cleans up its world when the mark cannot be read", async () => {
    const clock = virtualClock();
    const { calls, port } = memoryWorld(clock, { markerFails: true });
    const record = await measureBusyPlace({
      world: port,
      meters: providers().meters,
      clock,
      limits,
    });
    expect(record).toMatchObject({ status: "failed", acts: 0, cleanedUp: true });
    expect(calls.cleanUps).toBe(1);
  });

  it("cleans up its world when an act fails", async () => {
    const clock = virtualClock();
    const { calls, port } = memoryWorld(clock, { failAt: 10 });
    const record = await measureBusyPlace({
      world: port,
      meters: providers().meters,
      clock,
      limits,
    });
    expect(record).toMatchObject({ status: "failed", reason: "socket hang up", cleanedUp: true });
    expect(calls.cleanUps).toBe(1);
  });

  it("refuses a world not marked disposable before any act, and never cleans it up", async () => {
    for (const packId of ["clockgrove.fixture-hall", "clockgrove.disposable.", null]) {
      const clock = virtualClock();
      const { calls, port } = memoryWorld(clock, { packId });
      const { urls, meters } = providers();
      const record = await measureBusyPlace({ world: port, meters, clock, limits });
      expect(record).toMatchObject({ status: "refused", acts: 0, cleanedUp: false });
      expect(calls).toEqual({ acts: 0, probes: 0, cleanUps: 0 });
      expect(urls).toEqual([]);
    }
  });
});

/** A Postgres server that accepts the client and then never answers its query. */
async function silentPostgres() {
  let queried;
  const queryArrived = new Promise((resolve) => {
    queried = resolve;
  });
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    let started = false;
    socket.on("data", () => {
      if (started) return queried();
      started = true;
      const ready = Buffer.alloc(15);
      ready.write("R", 0);
      ready.writeInt32BE(8, 1); // AuthenticationOk
      ready.writeInt32BE(0, 5);
      ready.write("Z", 9);
      ready.writeInt32BE(5, 10); // ReadyForQuery, idle
      ready.write("I", 14);
      socket.write(ready);
    });
    socket.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, sockets, queryArrived };
}

describe("the staging run's ending (issue 1967)", () => {
  it("fails provisioning within its bound when the database stops answering", async () => {
    const { provisionHostedWorld } = await import("../../apps/runtime/local/hosted-fixture.ts");
    const { FIXTURE_PACK } = await import("../../apps/runtime/local/world-pack.ts");
    const { server, sockets, queryArrived } = await silentPostgres();
    try {
      const startedAt = Date.now();
      const provisioning = provisionHostedWorld(
        FIXTURE_PACK,
        `postgres://busy@127.0.0.1:${server.address().port}/busy`,
        undefined,
        "staging",
        { timeoutMs: 500 },
      );
      await expect(provisioning).rejects.toThrow("Query read timeout");
      await queryArrived; // The query was sent and left unanswered.
      expect(Date.now() - startedAt).toBeLessThan(10_000);
    } finally {
      for (const socket of sockets) socket.destroy();
      server.close();
    }
  }, 30_000);

  it("ends the process with the run's code and writes the report while a query never answers", async () => {
    const { server, sockets, queryArrived } = await silentPostgres();
    const out = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "busy-place-ending-"));
    const script = pathToFileURL(
      path.join(
        path.dirname(fileURLToPath(import.meta.url)),
        "../../scripts/ci/qualify-busy-place-staging.mjs",
      ),
    ).href;
    const child = `
      const { endRun, withClient } = await import(${JSON.stringify(script)});
      let started;
      const querying = new Promise((resolve) => { started = resolve; });
      withClient("postgres://busy@127.0.0.1:${server.address().port}/busy", (client) => {
        started();
        return client.query("SELECT 1");
      }).catch(() => {});
      await querying;
      setInterval(() => {}, 60_000); // A timer still open.
      await endRun(${JSON.stringify(out)}, {
        status: "passed",
        cleanedUp: true,
        curve: [{ clients: 1, answers: { committed: 3 } }],
      });
    `;
    try {
      const startedAt = Date.now();
      const ended = await new Promise((resolve, reject) => {
        const process_ = spawn(process.execPath, ["--input-type=module", "-e", child], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let output = "";
        process_.stdout.on("data", (chunk) => (output += chunk));
        process_.stderr.on("data", (chunk) => (output += chunk));
        const deadline = setTimeout(() => {
          process_.kill("SIGKILL");
          reject(new Error(`the run did not end by its deadline: ${output}`));
        }, 15_000);
        process_.on("exit", (code, signal) => {
          clearTimeout(deadline);
          resolve({ code, signal, output });
        });
      });
      expect(ended).toMatchObject({ code: 0, signal: null });
      await queryArrived; // The query was sent and left unanswered.
      expect(Date.now() - startedAt).toBeLessThan(15_000);
      const report = JSON.parse(await readFile(path.join(out, "busy-place.json"), "utf8"));
      expect(report).toMatchObject({ status: "passed", cleanedUp: true });
    } finally {
      for (const socket of sockets) socket.destroy();
      server.close();
      await rm(out, { recursive: true, force: true });
    }
  }, 30_000);
});
