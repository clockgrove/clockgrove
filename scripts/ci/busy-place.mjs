// The busy-place measurement of a deployed world (issue 1967): the runtime runbook's hot-space curve
// (docs/runbooks/runtime.md, "Deployed busy place") driven against one world, with no provider in
// it. A world port and meter adapters (./busy-place-meters.mjs) bind it: the staging driver
// (./qualify-busy-place-staging.mjs) to a disposable world on staging, tests/ci/busy-place.test.mjs
// to an in-memory world and recorded provider answers.
//
// The world port: marker() -> { packId, worldId } read back from the world's own provisioning
// record; placement() -> { owner: { locationHint, colo, databaseRoundTripMs }, database: { region } },
// `colo` where the owner observes itself running and `databaseRoundTripMs` the median round trip it
// measures from there (apps/runtime/src/database-distance.ts); act(client) ->
// { status, code } for one `world.weather.set` sent as client `client`; probe() for one round trip
// that reaches the Worker but no owner; cleanUp(), which checks for itself that the world it changes
// is marked disposable, since it also runs when marker() failed. The meters: lane.read(window) ->
// { laneMs, dbRoundTripsPerAct, catchUps } from the runtime's own points, and providers,
// each { name, mark?(), read(window, { start, end }) -> { figures, leftOut } }, where
// start and end are its mark() readings as the window opened and closed. A meter that throws is left
// out with its reason; it never fails the measurement.

import { databaseDistance, NEAR_DATABASE_MS } from "../../apps/runtime/src/database-distance.ts";

/** The hot-space curve of apps/runtime/test/load-curves.long-run.test.ts, in concurrent clients. */
export const CURVE = [1, 2, 4, 8, 16, 32, 48, 64, 96];
export const LIMITS = {
  /** Every act the run may send, the curve and the 1,000-act window together. */
  acts: 7_000,
  /** Wall time from the first read of the world to the end of its clean-up; below the hosted
   * command's 110 minutes. */
  wallMs: 100 * 60_000,
  /** One closed-loop window for each curve point, which also stops at its share of the acts. */
  pointMs: 20_000,
  /** The metered window's committed acts, sent by `meteredClients` closed-loop clients in at most
   * `meteredAttempts` acts; the curve's acts leave these free. */
  meteredActs: 1_000,
  meteredAttempts: 2_000,
  meteredClients: 8,
  /** The metered quiet window. */
  asleepMs: 60 * 60_000,
  /** Kept before the hour asleep for the last acts' answers and the reading that opens it. */
  marginMs: 90_000,
  /** Left after the last window before the meters are read, for the providers to ingest it. */
  settleMs: 5 * 60_000,
  /** Kept free at the end for reading the meters, then for the clean-up. */
  readsMs: 10 * 60_000,
  cleanUpMs: 5 * 60_000,
  /** Client round trips sampled before the curve. */
  probes: 10,
};
/** A world is disposable only when its ready provisioning case carries a pack id under this. */
export const DISPOSABLE_PACK_PREFIX = "clockgrove.disposable.";
/** The owner's median database round trip from which on it is recorded as placed far from it. */
export { NEAR_DATABASE_MS };

export const isDisposable = (packId) =>
  typeof packId === "string" &&
  packId.startsWith(DISPOSABLE_PACK_PREFIX) &&
  packId.length > DISPOSABLE_PACK_PREFIX.length;

/** The answer of an act that got no status from `world.act` within the request's time limit. */
export const UNANSWERED = "unanswered";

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
 * `passed`, `incomplete` (the 1,000-act window committed fewer within its attempts, or the hour asleep was
 * not measured whole), `refused` (the
 * world is not marked disposable: nothing was sent and nothing cleaned), `limit` (a hard limit ended
 * it) or `failed`. `clock` is { now(): ms, sleep(ms, signal?) }; an aborted sleep never resolves.
 */
export async function measureBusyPlace({
  world,
  meters,
  clock = { now: () => Date.now(), sleep },
  limits = LIMITS,
  curve = CURVE,
}) {
  const started = clock.now();
  // The clean-up ends by `deadline`, the meters are read before its reserve and acts stop before both.
  const deadline = started + limits.wallMs;
  const readsBy = deadline - limits.cleanUpMs;
  const actsBy = readsBy - limits.readsMs;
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
  let refused = false;
  let client = 0;

  // Every act passes this gate first, so neither limit is ever overrun.
  const act = async () => {
    if (record.acts >= limits.acts) throw new LimitReached(`act limit ${limits.acts} reached`);
    if (clock.now() >= actsBy) throw new LimitReached(`time limit ${limits.wallMs} ms reached`);
    record.acts += 1;
    const sentAt = clock.now();
    const { status, code } = await world.act(client++);
    // A world too slow to answer in time is a measurement, not a failure of the run.
    const answer =
      status === 200 ? "committed" : status === undefined ? UNANSWERED : `${status} ${code}`;
    return { waitMs: clock.now() - sentAt, answer };
  };

  // `clients` closed loops while `until({ started, committed, inFlight })` holds; any loop's limit
  // stops the others.
  const drive = async (clients, until) => {
    const waits = [];
    const answers = {};
    const count = { started: 0, committed: 0, inFlight: 0 };
    let stopped;
    const from = clock.now();
    await Promise.all(
      Array.from({ length: clients }, async () => {
        while (stopped === undefined && until(count)) {
          count.started += 1;
          count.inFlight += 1;
          try {
            const { waitMs, answer } = await act();
            waits.push(waitMs);
            answers[answer] = (answers[answer] ?? 0) + 1;
            if (answer === "committed") count.committed += 1;
          } catch (error) {
            stopped ??= error;
          } finally {
            count.inFlight -= 1;
          }
        }
      }),
    );
    if (stopped !== undefined) throw stopped;
    return { from, to: clock.now(), waits, answers, started: count.started };
  };

  // `operation()` unless the clock reaches `at` first, which is a hard limit.
  const within = async (at, operation, what) => {
    const left = at - clock.now();
    if (left <= 0) throw new LimitReached(`time limit ${limits.wallMs} ms reached before ${what}`);
    const timer = new AbortController();
    try {
      return await Promise.race([
        operation(),
        clock.sleep(left, timer.signal).then(() => {
          throw new LimitReached(`time limit ${limits.wallMs} ms reached during ${what}`);
        }),
      ]);
    } finally {
      timer.abort();
    }
  };
  // A meter read past its reserve is left out with that reason, like any meter that throws.
  const readWithin = (read) => readMeter(() => within(readsBy, read, "reading the meters"));
  // Waits `ms`, worked out again right before the wait, never past `at`.
  const waitUntil = async (ms, at) => {
    const wait = Math.min(ms, at - clock.now());
    if (wait > 0) await clock.sleep(wait);
  };
  // The meter reads start by `readsFrom`, so they and the clean-up keep their reserves.
  const readsFrom = readsBy - limits.readsMs;

  try {
    const marker = await within(readsBy, () => world.marker(), "reading the mark");
    if (!isDisposable(marker?.packId)) {
      refused = true;
      throw new Refused(
        `world ${marker?.worldId ?? "(unknown)"} is not marked disposable (pack ${marker?.packId ?? "(none)"}); nothing was sent`,
      );
    }
    record.world = marker;
    record.placement = await within(readsBy, () => world.placement(), "reading the placement");

    const probes = [];
    for (let probe = 0; probe < limits.probes; probe++) {
      const sentAt = clock.now();
      await within(readsBy, () => world.probe(), "the round trip");
      probes.push(clock.now() - sentAt);
    }
    record.roundTrip = { samples: probes.length, ...quantiles(probes) };

    // Each point's share of the acts the 1,000-act window leaves, so one fast point cannot spend
    // the others' and the metered window's.
    let curveActs = Math.max(0, limits.acts - limits.meteredAttempts);
    const points = [];
    for (const [index, clients] of curve.entries()) {
      const end = clock.now() + limits.pointMs;
      const share = Math.floor(curveActs / (curve.length - index));
      const window = await within(
        readsBy,
        () => drive(clients, ({ started }) => started < share && clock.now() < end),
        "the curve",
      );
      curveActs -= window.started;
      points.push({ clients, window: { ...window, capped: window.started >= share } });
      // More clients would only wait behind the acts this point left in the lane.
      if (window.answers[UNANSWERED]) break;
    }

    const providers = meters.providers ?? [];
    // A provider that counts from readings (PostgreSQL's statistics) takes one as each window opens
    // and closes; the 1,000-act window closes as the hour asleep opens.
    const mark = () =>
      Promise.all(providers.map((meter) => readMeter(async () => (await meter.mark?.()) ?? null)));
    // A reading not done by `at` is `{ late: reason }`; a provider's own failure is left out.
    const markWithin = (at) =>
      within(at, mark, "a meter reading").catch((error) => {
        if (error instanceof LimitReached) return { late: reason(error) };
        throw error;
      });
    const opened = await markWithin(readsBy);
    // The hour asleep ends early enough for the providers' ingestion before the reads; it is
    // measured whole or not at all, never shortened. The time left is worked out after each
    // reading, right before each wait.
    const quietBy = readsFrom - limits.settleMs;
    // A slow world's metered acts stop while the hour asleep still fits; the figures are for the
    // acts it did send.
    const meteredBy = quietBy - limits.asleepMs - limits.marginMs;
    // Until `meteredActs` commit: an act refused or throttled is sent again, up to the attempts.
    const metered = await within(
      readsBy,
      () =>
        drive(
          limits.meteredClients,
          ({ started, committed, inFlight }) =>
            committed + inFlight < limits.meteredActs &&
            started < limits.meteredAttempts &&
            clock.now() < meteredBy,
        ),
      "the 1,000-act window",
    );
    const meteredCommitted = metered.answers.committed ?? 0;
    const asleepOpened = await markWithin(quietBy);
    let asleep;
    let closed;
    let notMeasured;
    if (asleepOpened.late) notMeasured = `the reading that opens it was late: ${asleepOpened.late}`;
    else if (clock.now() + limits.asleepMs > quietBy)
      notMeasured = `it no longer fits within the time limit ${limits.wallMs} ms`;
    else {
      const asleepFrom = clock.now();
      await clock.sleep(limits.asleepMs);
      asleep = { from: asleepFrom, to: clock.now() };
      closed = await markWithin(readsFrom);
      if (closed.late) notMeasured = `the reading that closes it was late: ${closed.late}`;
    }
    await waitUntil(limits.settleMs, readsFrom);

    for (const { clients, window } of points) {
      const seconds = (window.to - window.from) / 1000;
      const lane = await readWithin(() => meters.lane.read(span(window)));
      record.curve.push({
        clients,
        acts: window.waits.length,
        capped: window.capped,
        answers: window.answers,
        seconds,
        actsPerSecond: (window.answers.committed ?? 0) / seconds,
        waitMs: quantiles(window.waits),
        ...lane,
      });
    }
    // Measured by the owner itself before the first act: an act's own statements wait on others.
    const ownerDbRoundTripMs = record.placement?.owner?.databaseRoundTripMs ?? null;
    record.placement = {
      ...record.placement,
      ownerDbRoundTripMs,
      verdict:
        typeof ownerDbRoundTripMs !== "number" ? "unknown" : databaseDistance(ownerDbRoundTripMs),
    };
    const readProviders = (window, start, end) =>
      Promise.all(
        providers.map(async (meter, index) => [
          meter.name,
          await readWithin(() =>
            meter.read(span(window), { start: start?.[index], end: end?.[index] }),
          ),
        ]),
      ).then(Object.fromEntries);
    record.windows.thousandActs = {
      ...span(metered),
      acts: metered.waits.length,
      committed: meteredCommitted,
      complete: meteredCommitted >= limits.meteredActs,
      answers: metered.answers,
      lane: await readWithin(() => meters.lane.read(span(metered))),
      providers: await readProviders(metered, opened, asleepOpened),
    };
    record.windows.asleep =
      notMeasured === undefined
        ? { ...span(asleep), providers: await readProviders(asleep, asleepOpened, closed) }
        : { measured: false, reason: notMeasured };
    const short = [];
    if (meteredCommitted < limits.meteredActs)
      short.push(
        `the 1,000-act window committed ${meteredCommitted} of ${limits.meteredActs} in ${metered.waits.length} acts`,
      );
    if (notMeasured !== undefined) short.push(`the hour asleep was not measured: ${notMeasured}`);
    record.status = short.length === 0 ? "passed" : "incomplete";
    if (short.length > 0) record.reason = short.join("; ");
  } catch (error) {
    record.status =
      error instanceof Refused ? "refused" : error instanceof LimitReached ? "limit" : "failed";
    record.reason = reason(error);
  } finally {
    // Every step above ends by `readsBy`, so the clean-up keeps its own `cleanUpMs`.
    // Also when marker() failed: the port's clean-up checks the mark itself before changing anything.
    if (!refused) {
      try {
        await within(deadline, () => world.cleanUp(), "the clean-up");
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

/** Real time; an aborted sleep clears its timer and never resolves. */
function sleep(ms, signal) {
  return new Promise((done) => {
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", () => clearTimeout(timer), { once: true });
  });
}

const span = ({ from, to }) => ({
  from: new Date(from).toISOString(),
  to: new Date(to).toISOString(),
});
