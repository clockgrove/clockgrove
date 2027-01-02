import { describe, expect, it } from "vitest";
import {
  explainRuntimeFailure,
  workersLogRecords,
  workersLogsQuery,
  workersLogsRefusal,
} from "../../scripts/ci/workers-logs.mjs";

// Built at run time, so no secret-shaped bytes are committed.
const connection = ["postgres", "://runtime:", "p".repeat(12), "@db.example.test/world"].join("");
const token = "t".repeat(40);
const id = "queue-duplicate-1765700000000";

// The shape of a Workers Observability `view: "events"` answer (result.events.events[]), with the
// runtime's record under `source` as Workers Logs indexes a logged object.
const event = (source, workers = {}, timestamp = 1765700001000) => ({
  $metadata: {
    id: `e-${timestamp}`,
    level: "error",
    message: "",
    service: "clockgrove-staging-runtime",
  },
  $workers: {
    scriptName: "clockgrove-staging-runtime",
    eventType: "fetch",
    outcome: "ok",
    ...workers,
  },
  dataset: "cloudflare-workers",
  source,
  timestamp,
});
const ownerFailed = {
  schemaVersion: 1,
  level: "error",
  event: "world_owner_failed",
  commandId: id,
  tenantId: "tenant-a",
  failureClass: "internal",
  retryable: false,
  site: "placement",
  error: {
    name: "Error",
    message: `connect ${connection} failed`,
    stack: `at ${connection}`,
    sqlState: "42501",
  },
};
const answer = (events) => ({
  success: true,
  errors: [],
  messages: [],
  result: { events: { count: events.length, events } },
});
const recorded = answer([
  event(
    { ...ownerFailed, error: { ...ownerFailed.error, name: token, sqlState: "42501 or more" } },
    { entrypoint: "SpaceDO", durableObjectId: "d".repeat(64) },
    1765700002000,
  ),
  event(ownerFailed, { entrypoint: "SpaceDO", durableObjectId: "d".repeat(64) }),
  event({ ...ownerFailed, commandId: "queue-duplicate-other" }),
  {
    ...event(undefined, {}, 1765700003000),
    $metadata: {
      message: JSON.stringify({
        event: "world_command_answered",
        commandId: id,
        code: "world_command_failed",
        status: 500,
        level: "info",
      }),
    },
  },
]);

describe("Workers Logs lookup for a failed cloud-suite request", () => {
  it("asks for the Worker's events naming the id", () => {
    expect(workersLogsQuery({ scriptName: "w", needle: id, from: 1, to: 2 })).toMatchObject({
      view: "events",
      timeframe: { from: 1, to: 2 },
      parameters: {
        filters: [{ key: "$workers.scriptName", operation: "eq", type: "string", value: "w" }],
        needle: { value: id, isRegex: false, matchCase: true },
      },
    });
  });

  it("keeps only the id's records and their fixed-vocabulary fields, never messages or secrets", () => {
    const records = workersLogRecords(recorded, id, { CLOUDFLARE_API_TOKEN: token });
    expect(records).toEqual([
      {
        event: "world_owner_failed",
        level: "error",
        failureClass: "internal",
        errorName: "Error",
        sqlState: "42501",
        site: "placement",
        owner: "SpaceDO",
        outcome: "ok",
      },
      // The error name equal to a secret value is dropped whole.
      {
        event: "world_owner_failed",
        level: "error",
        failureClass: "internal",
        site: "placement",
        owner: "SpaceDO",
        outcome: "ok",
      },
      {
        event: "world_command_answered",
        level: "info",
        code: "world_command_failed",
        status: 500,
        owner: "Worker",
        outcome: "ok",
      },
    ]);
    const printed = JSON.stringify(records);
    for (const secret of [connection, token, "postgres", "db.example.test", "connect"])
      expect(printed).not.toContain(secret);
  });

  it("names a refused token's missing permission with status and codes only", async () => {
    const refused = new Response(
      JSON.stringify({
        success: false,
        errors: [{ code: 10000, message: `Authentication error ${token}` }],
      }),
      { status: 403 },
    );
    expect(await workersLogsRefusal(refused)).toBe(
      "HTTP 403 (codes 10000); the token needs Workers Observability Read",
    );
  });

  it("polls until the failure record arrives, then stops", async () => {
    let clock = 0;
    const bodies = [answer([]), recorded];
    const requests = [];
    const lines = await explainRuntimeFailure({
      accountId: "a".repeat(32),
      scriptName: "clockgrove-staging-runtime",
      token,
      id,
      since: 1765700000000,
      deadline: 60_000,
      env: {},
      pollMs: 0,
      now: () => (clock += 1),
      request: async (url, init) => {
        requests.push({ url, body: JSON.parse(init.body) });
        return new Response(JSON.stringify(bodies.shift() ?? recorded));
      },
    });
    expect(requests).toHaveLength(2);
    expect(requests[0].url).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${"a".repeat(32)}/workers/observability/telemetry/query`,
    );
    expect(lines[0]).toBe(
      `Workers Logs ${id}: event=world_owner_failed level=error failureClass=internal errorName=Error sqlState=42501 site=placement owner=SpaceDO outcome=ok`,
    );
  });

  it("says so when no failure record arrives by the deadline", async () => {
    let clock = 0;
    const lines = await explainRuntimeFailure({
      accountId: "a",
      scriptName: "w",
      token,
      id,
      since: 0,
      deadline: 3,
      pollMs: 1,
      now: () => (clock += 1),
      request: async () => new Response(JSON.stringify(answer([]))),
    });
    expect(lines).toEqual([
      `Workers Logs ${id}: no failure record for ${id} in Workers Logs by the deadline`,
    ]);
  });
});
