import { AsyncLocalStorage } from "node:async_hooks";

const borrowingTest = new AsyncLocalStorage();

export function withDatabaseTestContext(operation, context) {
  return borrowingTest.run(context, operation);
}

export function currentDatabaseTestContext() {
  return borrowingTest.getStore();
}

// Bind once when creating a world. The log callback runs on Miniflare's stream,
// which can outlive a borrow and need not have the caller's async context.
export function databaseWorkSink() {
  const task = currentDatabaseTestContext()?.task ?? globalThis.__vitest_worker__?.current;
  if (!task) return;
  return (kind, name, trips, flights) => {
    const rows = (task.meta.databaseWork ??= []);
    const prior = rows.find((row) => row.name === name && row.kind === kind);
    const row = { kind, name, trips, ...(flights !== undefined && { flights }) };
    if (!prior) rows.push(row);
    else if (trips > prior.trips || (trips === prior.trips && flights > prior.flights))
      Object.assign(prior, row);
  };
}

export function runtimeLogs(forward) {
  const record = databaseWorkSink();
  if (!record && !forward) return {};
  return {
    handleStructuredLogs(log) {
      const message = log.message;
      if (record && message.startsWith('{"event":"database_work",')) {
        const work = JSON.parse(message);
        record("worker", work.name, work.longestRun, work.roundTrips);
        if (work.longestRunWithOwners !== undefined)
          record("player", work.name, work.longestRunWithOwners, work.roundTripsWithOwners);
      }
      if (forward) forward(log);
      else if (log.level === "error" || log.level === "warn") console.error(message);
      else console.log(message);
    },
  };
}
