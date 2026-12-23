// The busy-place measurement of a deployed world (issue 1967): the runtime runbook's hot-space curve
// (docs/runbooks/runtime.md, "Deployed busy place") driven against one world, with no provider in
// it. A world port and meter adapters (./busy-place-meters.mjs) bind it: the staging driver
// (./qualify-busy-place-staging.mjs) to a disposable world on staging, tests/ci/busy-place.test.mjs
// to an in-memory world and recorded provider answers.
//
// The world port: marker() -> { packId, worldId } read back from the world's own provisioning
// record; placement() -> { owner: { locationHint }, database: { region } }; act(client) ->
// { status, code } for one `world.weather.set` sent as client `client`; probe() for one round trip
// that reaches the Worker but no owner; cleanUp(). The meters: lane.read(window) ->
// { laneMs, dbRoundTripsPerAct, ownerDbRoundTripMs } from the runtime's own points, and providers,
// each { name, mark?(), read(window, { start, end }) -> { figures, leftOut } }, where
// start and end are its mark() readings as the window opened and closed. A meter that throws is left
// out with its reason; it never fails the measurement.

/** The hot-space curve of apps/runtime/test/load-curves.long-run.test.ts, in concurrent clients. */
export const CURVE = [1, 2, 4, 8, 16, 32, 48, 64, 96];
export const LIMITS = {
  /** Every act the run may send, the curve and the 1,000-act window together. */
  acts: 6_000,
  /** Wall time from the first read of the world; below the hosted command's 110 minutes. */
  wallMs: 100 * 60_000,
  /** One closed-loop window for each curve point. */
  pointMs: 20_000,
  /** The metered window's acts, sent by `meteredClients` closed-loop clients. */
  meteredActs: 1_000,
  meteredClients: 8,
  /** The metered quiet window. */
  asleepMs: 60 * 60_000,
  /** Left after the last window before the meters are read, for the providers to ingest it. */
  settleMs: 5 * 60_000,
  /** Client round trips sampled before the curve. */
  probes: 10,
};
/** A world is disposable only when its ready provisioning case carries a pack id under this. */
export const DISPOSABLE_PACK_PREFIX = "clockgrove.disposable.";
/** The owner's median database round trip above which it is recorded as placed far from it. */
export const NEAR_DATABASE_MS = 10;

export const isDisposable = (packId) =>
  typeof packId === "string" &&
  packId.startsWith(DISPOSABLE_PACK_PREFIX) &&
  packId.length > DISPOSABLE_PACK_PREFIX.length;

class Refused extends Error {}
class LimitReached extends Error {}

/** Nearest-rank quantiles of `values`, as in qualify-wave3-load-curves.mjs `summary`. */
export function quantiles(values) {
  if (values.length === 0) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const at = (q) => sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)];
  return { p50: at(0.5), p95: at(0.95), max: sorted.at(-1) };
}

const reason = (error) => (error instanceof Error ? error.message : String(error));

/** Reads one meter, leaving it out with its reason when it throws. */
async function readMeter(read) {
  try {
    return await read();
  } catch (error) {
    return { figures: {}, leftOut: [{ figure: "*", reason: reason(error) }] };
  }
}

/**
 * Measures the busy place of `world`; returns the `clockgrove.busy-place` record, whose `status` is
 * `passed`, `refused` (the world is not marked disposable: nothing was sent and nothing cleaned),
 * `limit` (a hard limit ended it) or `failed`. `clock` is { now(): ms, sleep(ms) }.
 */
export async function measureBusyPlace({
  world,
  meters,
  clock = { now: () => Date.now(), sleep: (ms) => new Promise((done) => setTimeout(done, ms)) },
  limits = LIMITS,
  curve = CURVE,
}) {
  const started = clock.now();
  const deadline = started + limits.wallMs;
  const record = {
    kind: "clockgrove.busy-place",
    version: 1,
    status: "failed",
    startedAt: new Date(started).toISOString(),
    limits,
    acts: 0,
    curve: [],
    windows: {},
    cleanedUp: false,
  };
  let disposable = false;
  let client = 0;

  // Every act passes this gate first, so neither limit is ever overrun.
  const act = async () => {
    if (record.acts >= limits.acts) throw new LimitReached(`act limit ${limits.acts} reached`);
    if (clock.now() >= deadline) throw new LimitReached(`time limit ${limits.wallMs} ms reached`);
    record.acts += 1;
    const sentAt = clock.now();
    const { status, code } = await world.act(client++);
    return {
      waitMs: clock.now() - sentAt,
      answer: status === 200 ? "committed" : `${status} ${code}`,
    };
  };

  // `clients` closed loops while `until(acts started)` holds; any loop's limit stops the others.
  const drive = async (clients, until) => {
    const waits = [];
    const answers = {};
    let started = 0;
    let stopped;
    const from = clock.now();
    await Promise.all(
      Array.from({ length: clients }, async () => {
        while (stopped === undefined && until(started)) {
          started += 1;
          try {
            const { waitMs, answer } = await act();
            waits.push(waitMs);
            answers[answer] = (answers[answer] ?? 0) + 1;
          } catch (error) {
            stopped ??= error;
          }
        }
      }),
    );
    if (stopped !== undefined) throw stopped;
    return { from, to: clock.now(), waits, answers };
  };

  try {
    const marker = await world.marker();
    if (!isDisposable(marker?.packId))
      throw new Refused(
        `world ${marker?.worldId ?? "(unknown)"} is not marked disposable (pack ${marker?.packId ?? "(none)"}); nothing was sent`,
      );
    disposable = true;
    record.world = marker;
    record.placement = await world.placement();

    const probes = [];
    for (let probe = 0; probe < limits.probes; probe++) {
      const sentAt = clock.now();
      await world.probe();
      probes.push(clock.now() - sentAt);
    }
    record.roundTrip = { samples: probes.length, ...quantiles(probes) };

    const points = [];
    for (const clients of curve) {
      const end = clock.now() + limits.pointMs;
      const window = await drive(clients, () => clock.now() < end);
      points.push({ clients, window });
    }

    const providers = meters.providers ?? [];
    // A provider that counts from readings (PostgreSQL's statistics) takes one as each window opens
    // and closes; the 1,000-act window closes as the hour asleep opens.
    const mark = () =>
      Promise.all(providers.map((meter) => readMeter(async () => (await meter.mark?.()) ?? null)));
    const opened = await mark();
    const metered = await drive(limits.meteredClients, (done) => done < limits.meteredActs);
    // The quiet window and the providers' ingestion must both end before the deadline.
    if (clock.now() + limits.asleepMs + limits.settleMs > deadline)
      throw new LimitReached(`time limit ${limits.wallMs} ms leaves no hour asleep`);
    const asleepOpened = await mark();
    const asleepFrom = clock.now();
    await clock.sleep(limits.asleepMs);
    const asleep = { from: asleepFrom, to: clock.now() };
    const closed = await mark();
    await clock.sleep(limits.settleMs);

    for (const { clients, window } of points) {
      const seconds = (window.to - window.from) / 1000;
      const lane = await readMeter(() => meters.lane.read(span(window)));
      record.curve.push({
        clients,
        acts: window.waits.length,
        answers: window.answers,
        seconds,
        actsPerSecond: (window.answers.committed ?? 0) / seconds,
        waitMs: quantiles(window.waits),
        ...lane,
      });
    }
    // The owner's database round trip at one client, where no act waits on another.
    const ownerDbRoundTripMs = record.curve[0]?.ownerDbRoundTripMs ?? null;
    record.placement = {
      ...record.placement,
      ownerDbRoundTripMs,
      verdict:
        typeof ownerDbRoundTripMs !== "number"
          ? "unknown"
          : ownerDbRoundTripMs < NEAR_DATABASE_MS
            ? "near"
            : "far",
    };
    const readProviders = (window, start, end) =>
      Promise.all(
        providers.map(async (meter, index) => [
          meter.name,
          await readMeter(() => meter.read(span(window), { start: start[index], end: end[index] })),
        ]),
      ).then(Object.fromEntries);
    record.windows.thousandActs = {
      ...span(metered),
      acts: metered.waits.length,
      answers: metered.answers,
      lane: await readMeter(() => meters.lane.read(span(metered))),
      providers: await readProviders(metered, opened, asleepOpened),
    };
    record.windows.asleep = {
      ...span(asleep),
      providers: await readProviders(asleep, asleepOpened, closed),
    };
    record.status = "passed";
  } catch (error) {
    record.status =
      error instanceof Refused ? "refused" : error instanceof LimitReached ? "limit" : "failed";
    record.reason = reason(error);
  } finally {
    if (disposable) {
      try {
        await world.cleanUp();
        record.cleanedUp = true;
      } catch (error) {
        record.status = "failed";
        record.reason = `${record.reason ? `${record.reason}; ` : ""}clean-up failed: ${reason(error)}`;
      }
    }
    record.endedAt = new Date(clock.now()).toISOString();
  }
  return record;
}

const span = ({ from, to }) => ({
  from: new Date(from).toISOString(),
  to: new Date(to).toISOString(),
});
