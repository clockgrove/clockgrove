// The deployed runtime's own account of one failed request, read from Workers Logs by the cloud
// suite (tests/cloud) when a runtime request it made fails. The runtime logs one structured record
// per failure (`runtimeLogRecord`: `world_owner_failed` from the owner that caught it,
// `world_command_failed` from the Worker), each carrying the request's ids and a `failureClass`.
// This reads the records naming one id through Cloudflare's Workers Observability query API
// (POST accounts/<account>/workers/observability/telemetry/query, which needs the token's Workers
// Observability Read) and keeps only fixed-vocabulary fields: never a message, stack, URL or any
// other value that could hold a secret.
import { maskSecretValues } from "../check-secrets.mjs";

const API = "https://api.cloudflare.com/client/v4";

/** The fields printed, each from the runtime's own record unless named otherwise. */
export const WORKERS_LOG_FIELDS = [
  "event",
  "level",
  "failureClass",
  "code",
  "status",
  "errorName",
  "sqlState",
  "site",
  "owner",
  "outcome",
];

// A value from a fixed vocabulary: an identifier, never free text.
const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u;
const identifier = (value, env) => {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) return undefined;
  // Belt and braces: an identifier-shaped secret is dropped whole, not printed masked.
  return maskSecretValues(value, env) === value ? value : undefined;
};

/** The ad-hoc events query for `needle`'s records of `scriptName` between `from` and `to` (ms). */
export function workersLogsQuery({ scriptName, needle, from, to }) {
  return {
    queryId: "clockgrove-cloud-suite-failure",
    timeframe: { from, to },
    view: "events",
    limit: 100,
    dry: true,
    parameters: {
      filters: [{ key: "$workers.scriptName", operation: "eq", type: "string", value: scriptName }],
      needle: { value: needle, isRegex: false, matchCase: true },
    },
  };
}

// The runtime's record inside one event: Workers Logs indexes a logged object's fields, which the
// query API returns under `source`; a record that reached it as text is parsed from the message.
function runtimeRecord(event) {
  if (event?.source && typeof event.source === "object" && typeof event.source.event === "string")
    return event.source;
  const message = event?.$metadata?.message;
  if (typeof message === "string" && message.startsWith("{")) {
    try {
      const parsed = JSON.parse(message);
      if (parsed && typeof parsed.event === "string") return parsed;
    } catch {
      /* Not a runtime record. */
    }
  }
  return undefined;
}

/**
 * The runtime records in a query `response` whose `commandId` (or `requestId`) is `id`, oldest
 * first, each reduced to `WORKERS_LOG_FIELDS`. `env`'s secret-named values are never printed.
 */
export function workersLogRecords(response, id, env = {}) {
  const events = response?.result?.events?.events;
  if (!Array.isArray(events)) return [];
  const records = [];
  for (const event of events) {
    const record = runtimeRecord(event);
    if (!record || (record.commandId !== id && record.requestId !== id)) continue;
    const workers = event.$workers ?? {};
    const summary = {
      event: identifier(record.event, env),
      level: identifier(record.level, env),
      failureClass: identifier(record.failureClass, env),
      code: identifier(record.code, env),
      status: Number.isInteger(record.status) ? record.status : undefined,
      errorName: identifier(record.error?.name, env),
      // A PostgreSQL failure's SQLSTATE: five digits or upper-case letters, nothing else.
      sqlState: /^[0-9A-Z]{5}$/u.test(record.error?.sqlState ?? "")
        ? record.error.sqlState
        : undefined,
      // The step of the owner's request that threw: a closed set (`RuntimeFailureSite`).
      site: identifier(record.site, env),
      // The owner that logged it: a Durable Object class, or the Worker itself.
      owner:
        identifier(workers.entrypoint, env) ??
        (typeof workers.durableObjectId === "string" ? "DurableObject" : "Worker"),
      outcome: identifier(workers.outcome, env),
    };
    const timestamp = Number(event.timestamp ?? event.$metadata?.startTime ?? 0);
    records.push({
      timestamp: Number.isFinite(timestamp) ? timestamp : 0,
      summary: Object.fromEntries(Object.entries(summary).filter(([, v]) => v !== undefined)),
    });
  }
  return records.sort((a, b) => a.timestamp - b.timestamp).map(({ summary }) => summary);
}

/** One line per record, `field=value` in `WORKERS_LOG_FIELDS` order. */
export function describeWorkersLogRecords(records) {
  return records.map((record) =>
    WORKERS_LOG_FIELDS.filter((field) => record[field] !== undefined)
      .map((field) => `${field}=${record[field]}`)
      .join(" "),
  );
}

/** Why the query API refused, safe for CI logs: the status and Cloudflare's numeric codes only. */
export async function workersLogsRefusal(response) {
  let codes = [];
  try {
    const body = await response.json();
    codes = (Array.isArray(body?.errors) ? body.errors : [])
      .map((error) => error?.code)
      .filter(Number.isInteger)
      .slice(0, 3);
  } catch {
    /* The status alone. */
  }
  const permission =
    response.status === 401 || response.status === 403 || codes.includes(10000)
      ? "; the token needs Workers Observability Read"
      : "";
  return `HTTP ${response.status}${codes.length ? ` (codes ${codes.join(", ")})` : ""}${permission}`;
}

/** A failure record: the one that names the cause. */
export const isFailureRecord = (record) => /_failed$/u.test(record.event ?? "");

/**
 * Polls Workers Logs for `id`'s records from `since` (ms) until a failure record arrives or
 * `deadline` (ms) passes; logs can lag the response by seconds. Returns the lines to print.
 */
export async function explainRuntimeFailure({
  accountId,
  scriptName,
  token,
  id,
  since,
  deadline,
  env = process.env,
  request = fetch,
  pollMs = 2_000,
  now = Date.now,
}) {
  if (!token || !accountId || !scriptName)
    return ["Workers Logs not read: no Cloudflare API token, account or Worker name"];
  const url = `${API}/accounts/${accountId}/workers/observability/telemetry/query`;
  // Clock skew between this runner and Cloudflare: look a minute either side.
  const from = since - 60_000;
  let records = [];
  for (;;) {
    let response;
    try {
      response = await request(url, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(
          workersLogsQuery({ scriptName, needle: id, from, to: now() + 60_000 }),
        ),
        signal: AbortSignal.timeout(Math.max(1_000, Math.min(30_000, deadline - now()))),
      });
    } catch (error) {
      return [
        `Workers Logs unreadable: ${error?.name === "TimeoutError" ? "timed out" : "request failed"}`,
      ];
    }
    if (!response.ok) return [`Workers Logs unreadable: ${await workersLogsRefusal(response)}`];
    records = workersLogRecords(await response.json().catch(() => null), id, env);
    if (records.some(isFailureRecord) || now() + pollMs > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  const lines = describeWorkersLogRecords(records);
  if (!records.some(isFailureRecord))
    lines.push(`no failure record for ${id} in Workers Logs by the deadline`);
  return lines.map((line) => `Workers Logs ${id}: ${line}`);
}
