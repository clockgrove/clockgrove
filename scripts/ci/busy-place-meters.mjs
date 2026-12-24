// The providers' own meters for the busy-place measurement (./busy-place.mjs), one small adapter
// each. Every adapter takes its transport (`request`, a fetch, or `query`, a SQL query function),
// so tests/ci/busy-place.test.mjs feeds it recorded answers. A figure a provider refuses, or does
// not report, is left out with the reason and the permission it would need; it is never estimated.
// Each read is a few bounded requests; the providers' HTTP APIs are queried directly, as
// qualify-wave3-platform.mjs does, since the meters need four reads and no SDK covers them all.

const CLOUDFLARE = "https://api.cloudflare.com/client/v4";
const NEON = "https://console.neon.tech/api/v2";
const TIMEOUT_MS = 30_000;
export const PERMISSIONS = {
  cloudflare: "Account Analytics: Read on CLOUDFLARE_API_TOKEN",
  cloudflareNamespaces: "Workers Scripts: Read on CLOUDFLARE_API_TOKEN",
  neonConsumption:
    "Neon's consumption API on NEON_API_KEY: an organization API key on a plan that offers it (Scale or above)",
  neonProject: "Project read on NEON_API_KEY",
};

const leftOut = (figures, reason, permission) =>
  figures.map((figure) => ({ figure, reason, ...(permission ? { permission } : {}) }));
const number = (value) => (value === null || value === undefined ? null : Number(value));
/** The total of `read(row)` over the rows that report it, or undefined when none does: a figure no
 * row reports is not a measured zero. */
const sum = (rows, read) => {
  const values = rows.map(read).filter((value) => value !== null && value !== undefined);
  if (values.length === 0) return undefined;
  const total = values.reduce((at, value) => at + Number(value), 0);
  if (!Number.isFinite(total)) throw new Error("a figure that is not a number");
  return total;
};
/** `figures` with each undefined one moved to `leftOut` with `reason`. */
const reported = (figures, reason) => {
  const out = { figures: {}, leftOut: [] };
  for (const [figure, value] of Object.entries(figures))
    if (value === undefined) out.leftOut.push({ figure, reason });
    else out.figures[figure] = value;
  return out;
};

async function json(request, url, init, permission) {
  const response = await request(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (response.status === 401 || response.status === 403)
    throw Object.assign(new Error(`HTTP ${response.status}`), { permission });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/** Reads `figures` with `read`, leaving them all out, with any permission, when it throws. */
async function guarded(figures, read) {
  try {
    return await read();
  } catch (error) {
    return { figures: {}, leftOut: leftOut(figures, error.message, error.permission) };
  }
}

const requestsQuery = `query BusyPlace($account: string!, $script: string!, $from: Time!, $to: Time!) {
  viewer {
    accounts(filter: { accountTag: $account }) {
      workersInvocationsAdaptive(limit: 1000, filter: {
        scriptName: $script, datetime_geq: $from, datetime_lt: $to
      }) { sum { requests } }
      durableObjectsInvocationsAdaptiveGroups(limit: 1000, filter: {
        scriptName: $script, datetime_geq: $from, datetime_lt: $to
      }) { sum { requests } }
    }
  }
}`;
// The periodic dataset has no scriptName filter; a Worker's objects are found by their namespaces.
const awakeQuery = `query BusyPlaceAwake($account: string!, $namespaces: [string!], $from: Time!, $to: Time!) {
  viewer {
    accounts(filter: { accountTag: $account }) {
      durableObjectsPeriodicGroups(limit: 1000, filter: {
        namespaceId_in: $namespaces, datetimeMinute_geq: $from, datetimeMinute_lt: $to
      }) { sum { activeTime rowsWritten } }
    }
  }
}`;

/**
 * Cloudflare's GraphQL Analytics for the world's Worker `script`: Worker and Durable Object
 * requests, then, in a query of its own so that neither hides the other, Durable Object awake time
 * (activeTime, in microseconds) and SQLite rows written. They cover the whole Worker, so its own
 * cron triggers and any other world it serves count too.
 */
export function cloudflareAnalytics({ request = fetch, token, account, script }) {
  const authorization = `Bearer ${token}`;
  const query = async (text, variables) => {
    const body = await json(
      request,
      `${CLOUDFLARE}/graphql`,
      {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ query: text, variables: { account, ...variables } }),
      },
      PERMISSIONS.cloudflare,
    );
    const found = body.data?.viewer?.accounts?.[0];
    if (!body.errors?.length && found) return found;
    const message = body.errors?.map((error) => error.message).join("; ") || "no account";
    const denied = /not authori[sz]ed|permission|access/iu.test(message);
    throw Object.assign(new Error(message), denied && { permission: PERMISSIONS.cloudflare });
  };
  // No group in the window: nothing counted, or not yet ingested; Cloudflare cannot say which.
  const none = "no group reported in the window";
  const requests = (window) =>
    guarded(["workerRequests", "objectRequests"], async () => {
      const found = await query(requestsQuery, { script, ...window });
      const total = (rows) => sum(rows ?? [], (row) => row.sum?.requests);
      return reported(
        {
          workerRequests: total(found.workersInvocationsAdaptive),
          objectRequests: total(found.durableObjectsInvocationsAdaptiveGroups),
        },
        none,
      );
    });
  const awake = (window) =>
    guarded(["awakeMs", "objectRowsWritten"], async () => {
      const listed = await json(
        request,
        `${CLOUDFLARE}/accounts/${account}/workers/durable_objects/namespaces?per_page=1000`,
        { headers: { authorization } },
        PERMISSIONS.cloudflareNamespaces,
      );
      const namespaces = (listed.result ?? [])
        .filter((namespace) => namespace.script === script)
        .map(({ id }) => id);
      if (namespaces.length === 0) throw new Error("the Worker has no Durable Object namespace");
      const found = await query(awakeQuery, { namespaces, ...window });
      const rows = found.durableObjectsPeriodicGroups ?? [];
      const activeTime = sum(rows, (row) => row.sum?.activeTime);
      return reported(
        {
          awakeMs: activeTime === undefined ? undefined : activeTime / 1000,
          objectRowsWritten: sum(rows, (row) => row.sum?.rowsWritten),
        },
        none,
      );
    });
  return {
    name: "cloudflare",
    read: async ({ from, to }) => {
      const parts = await Promise.all([requests({ from, to }), awake({ from, to })]);
      return {
        figures: Object.assign({}, ...parts.map((part) => part.figures)),
        leftOut: parts.flatMap((part) => part.leftOut),
      };
    },
  };
}

const sqlTime = (iso) => {
  const seconds = Date.parse(iso) / 1000;
  if (!Number.isFinite(seconds)) throw new Error(`invalid time ${iso}`);
  return `toDateTime(${Math.floor(seconds)})`;
};

/**
 * The runtime's own Workers Analytics Engine points for world `worldId` in `dataset` (blobs
 * [name, tenantId, worldId, label], doubles [value, count], docs/runbooks/runtime.md "Metrics"):
 * time in the lane is `mailbox_service_ms` of `command` entries, database round trips are the
 * statements `activation_db_transactions` counts, and the owner's database round trip is the
 * median `lock_wait_ms` (one `begin_command` round trip). `catchUps` counts the durable catch-ups
 * that ran: Workflows alarms started (`alarm_batch_ms` labelled `catch-up`) and their steps
 * (`catch_up_step_ms`), none when the window's points report none (issue 1968). Points are sampled
 * under load, so every figure is weighted by `_sample_interval`.
 */
export function runtimePoints({ request = fetch, token, account, dataset, worldId }) {
  if (!/^[A-Za-z0-9_-]+$/u.test(worldId) || !/^[A-Za-z0-9_-]+$/u.test(dataset))
    throw new Error("unsafe world id or dataset name");
  const figures = ["laneMs", "dbRoundTripsPerAct", "ownerDbRoundTripMs", "catchUps"];
  return {
    name: "runtime",
    read: async ({ from, to }) => {
      const result = await guarded(figures, async () => {
        const sql = `SELECT blob1 AS name, blob4 AS label,
  SUM(_sample_interval) AS points,
  SUM(_sample_interval * double1) AS value,
  SUM(_sample_interval * double2) AS count,
  quantileExactWeighted(0.5)(double1, _sample_interval) AS p50,
  quantileExactWeighted(0.95)(double1, _sample_interval) AS p95
FROM "${dataset}"
WHERE blob3 = '${worldId}' AND timestamp >= ${sqlTime(from)} AND timestamp < ${sqlTime(to)}
  AND blob1 IN ('mailbox_service_ms', 'activation_db_transactions', 'lock_wait_ms',
    'alarm_batch_ms', 'catch_up_step_ms')
GROUP BY name, label
FORMAT JSON`;
        const body = await json(
          request,
          `${CLOUDFLARE}/accounts/${account}/analytics_engine/sql`,
          { method: "POST", headers: { authorization: `Bearer ${token}` }, body: sql },
          PERMISSIONS.cloudflare,
        );
        const row = (name, label) =>
          body.data?.find((point) => point.name === name && point.label === label);
        const lane = row("mailbox_service_ms", "command");
        const transactions = row("activation_db_transactions", "command");
        const lock = row("lock_wait_ms", "world");
        const out = { figures: {}, leftOut: [] };
        const missing = (figure) => out.leftOut.push({ figure, reason: "no point in the window" });
        if (lane && number(lane.points) > 0)
          out.figures.laneMs = {
            mean: number(lane.value) / number(lane.points),
            p50: number(lane.p50),
            p95: number(lane.p95),
          };
        else missing("laneMs");
        if (transactions && number(transactions.points) > 0)
          out.figures.dbRoundTripsPerAct = number(transactions.count) / number(transactions.points);
        else missing("dbRoundTripsPerAct");
        if (lock && number(lock.points) > 0) out.figures.ownerDbRoundTripMs = number(lock.p50);
        else missing("ownerDbRoundTripMs");
        // A window whose acts left points says how many catch-ups ran, none included.
        const points = (name, label) =>
          sum(
            body.data?.filter(
              (point) => point.name === name && (label === undefined || point.label === label),
            ) ?? [],
            (point) => point.points,
          ) ?? 0;
        if (lane && number(lane.points) > 0)
          out.figures.catchUps = {
            started: points("alarm_batch_ms", "catch-up"),
            steps: points("catch_up_step_ms"),
          };
        else missing("catchUps");
        return out;
      });
      // The measurement reads these figures beside each curve point.
      return { ...result.figures, ...(result.leftOut.length ? { leftOut: result.leftOut } : {}) };
    },
  };
}

/**
 * Neon's own meters for the project named `project`: its region, and from the consumption API
 * active (awake) time, compute (database) time and data written, in hourly buckets, so they cover
 * every hour the window overlaps and say so.
 */
export function neonConsumption({ request = fetch, key, project }) {
  const headers = { authorization: `Bearer ${key}`, accept: "application/json" };
  const figures = ["activeSeconds", "computeSeconds", "writtenBytes"];
  let found;
  const lookUp = async () => {
    found ??= await json(
      request,
      `${NEON}/projects?search=${encodeURIComponent(project)}&limit=10`,
      { headers },
      PERMISSIONS.neonProject,
    ).then(({ projects }) => {
      const match = projects?.find((candidate) => candidate.name === project);
      if (!match) throw new Error(`no Neon project ${project}`);
      return match;
    });
    return found;
  };
  return {
    name: "neon",
    region: async () => (await lookUp()).region_id,
    read: async ({ from, to }) => {
      let id;
      try {
        id = (await lookUp()).id;
      } catch (error) {
        return { figures: {}, leftOut: leftOut(figures, error.message, error.permission) };
      }
      const hour = (iso, up) => {
        const ms = Date.parse(iso);
        return new Date((up ? Math.ceil : Math.floor)(ms / 3_600_000) * 3_600_000).toISOString();
      };
      const covers = { from: hour(from, false), to: hour(to, true) };
      const consumption = await guarded(figures, async () => {
        const query = new URLSearchParams({
          from: covers.from,
          to: covers.to,
          granularity: "hourly",
          project_ids: id,
        });
        const body = await json(
          request,
          `${NEON}/consumption_history/projects?${query}`,
          { headers },
          PERMISSIONS.neonConsumption,
        );
        const periods = (body.projects ?? [])
          .filter((entry) => entry.project_id === id)
          .flatMap((entry) => entry.periods ?? [])
          .flatMap((period) => period.consumption ?? []);
        return reported(
          {
            activeSeconds: sum(periods, (row) => row.active_time_seconds),
            computeSeconds: sum(periods, (row) => row.compute_time_seconds),
            writtenBytes: sum(periods, (row) => row.written_data_bytes),
          },
          "no consumption reported for the project in the window",
        );
      });
      return { ...consumption, covers: { ...covers, granularity: "hourly" } };
    },
  };
}

const statistics = `SELECT xact_commit + xact_rollback AS transactions,
  tup_inserted + tup_updated + tup_deleted AS rows_written,
  active_time AS active_ms
FROM pg_stat_database WHERE datname = current_database()`;

/**
 * PostgreSQL's own statistics for the world's database, counted between readings taken as the
 * window opens and closes: transactions, rows written and time spent running statements. `query(sql)` resolves to
 * the rows; each call opens and closes its own connection, so no idle connection keeps a sleeping
 * database awake. They cover the whole database, the run's own readings included.
 */
export function postgresStatistics({ query }) {
  const figures = ["transactions", "rowsWritten", "databaseMs"];
  const read = async () => {
    const [row] = await query(statistics);
    if (!row) throw new Error("no statistics for the database");
    return row;
  };
  return {
    name: "postgres",
    mark: read,
    read: (_window, { start, end }) =>
      guarded(figures, async () => {
        if (start?.transactions === undefined || end?.transactions === undefined)
          throw new Error("no reading as the window opened and closed");
        const delta = (name) =>
          number(end[name]) === null || number(start[name]) === null
            ? undefined
            : number(end[name]) - number(start[name]);
        return reported(
          {
            transactions: delta("transactions"),
            rowsWritten: delta("rows_written"),
            databaseMs: delta("active_ms"),
          },
          "not reported by pg_stat_database",
        );
      }),
  };
}
