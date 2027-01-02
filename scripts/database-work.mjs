// Keep every test/work pair. Only the console view is shortened.
export const workKey = (row) => JSON.stringify([row.file, row.test, row.kind, row.name]);
export function maxima(rows) {
  const byWork = new Map();
  for (const row of rows) {
    const key = workKey(row);
    const prior = byWork.get(key);
    if (
      !prior ||
      prior.trips < row.trips ||
      (prior.trips === row.trips && prior.flights < row.flights)
    )
      byWork.set(key, row);
  }
  return [...byWork.values()].sort((a, b) => b.trips - a.trips || label(a).localeCompare(label(b)));
}

export const label = ({ file, test, kind, name }) => `${file} > ${test} > ${kind} ${name}`;
export const cost = (trips) => `${trips} trips (${(trips * 0.04).toFixed(2)} s)`;

export function printWork(rows) {
  if (!rows.length) return;
  // Ten lines keep a busy run scannable. The artifact has the full ranking.
  console.error("Longest database runs at 40 ms/trip:");
  for (const row of rows.slice(0, 10)) console.error(`${cost(row.trips)}  ${label(row)}`);
}
