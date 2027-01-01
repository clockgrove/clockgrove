// The owner-placement comparison (issue 2072): creates new owners by turns in both ways a Worker can
// (`OWNER_CREATION`, apps/runtime/src/owner-creation.ts) and says which brings them nearer the
// database. `probe(way)` creates one owner and reports its colo and both timings; `probe("caller")`
// answers the Worker's own timings. scripts/ci/qualify-owner-placement-staging.mjs hands it
// staging, tests/ci/owner-placement.test.mjs a fake.
import { databaseDistance, median } from "../../apps/runtime/src/database-distance.ts";

/** The default first: it stays unless the other is nearer. */
const WAYS = ["worker", "hint"];
/** Decision: eight owners each way, since Cloudflare may put each somewhere else; about a minute. */
export const OWNERS = 8;

const reason = (error) => (error instanceof Error ? error.message : String(error));
const rounded = (ms) => Math.round(ms * 10) / 10;

/**
 * The `clockgrove.owner-placement` record. `status` is `passed`, or `incomplete` when more than half
 * of either way's owners could not be measured; then there is no `nearer` to act on.
 */
export async function compareOwnerPlacement({ probe, owners = OWNERS, print = () => {} }) {
  const measured = async (way) => {
    try {
      const { colo, databaseRoundTripMs: ms, databaseThreeStatementMs: three } = await probe(way);
      if (!Number.isFinite(ms) || ms < 0) throw new Error("no round trip observed");
      if (!Number.isFinite(three) || three < 0)
        throw new Error("no three-statement timing observed");
      if (way !== "caller" && !/^[A-Z]{3}$/u.test(colo)) throw new Error("no data center observed");
      return {
        ...(way === "caller" ? {} : { colo }),
        roundTripMs: rounded(ms),
        threeStatementMs: rounded(three),
      };
    } catch (error) {
      return { leftOut: reason(error) };
    }
  };
  const timings = (sample) =>
    `one statement ${sample.roundTripMs} ms, three together ${sample.threeStatementMs} ms`;
  // The Worker runs beside the database, so its round trip is Hyperdrive's part, not distance.
  const caller = await measured("caller");
  print(`Worker beside the database: ${caller.leftOut ?? timings(caller)}`);
  const created = { worker: [], hint: [] };
  for (let turn = 0; turn < owners; turn += 1)
    for (const way of WAYS) {
      const owner = await measured(way);
      created[way].push(owner);
      print(
        `${way} ${turn + 1}: ${owner.leftOut ? `left out (${owner.leftOut})` : `${owner.colo} ${timings(owner)}`}`,
      );
    }
  const ways = Object.fromEntries(
    WAYS.map((way) => {
      const trips = created[way].flatMap(({ roundTripMs }) => roundTripMs ?? []);
      return [
        way,
        {
          owners: created[way],
          measured: trips.length,
          near: trips.filter((ms) => databaseDistance(ms) === "near").length,
          medianMs: trips.length === 0 ? null : median(trips),
        },
      ];
    }),
  );
  for (const way of WAYS)
    print(
      `${way}: median ${ways[way].medianMs ?? "unknown"} ms, ${ways[way].near} of ${ways[way].measured} near`,
    );
  const passed = WAYS.every((way) => ways[way].measured * 2 >= owners);
  const nearer = ways.hint.medianMs < ways.worker.medianMs ? "hint" : "worker";
  print(
    passed
      ? `Nearer: OWNER_CREATION=${nearer}`
      : "Too few owners were measured to choose a way; run it again",
  );
  return {
    kind: "clockgrove.owner-placement",
    version: 1,
    status: passed ? "passed" : "incomplete",
    caller,
    ways,
    ...(passed ? { nearer } : {}),
  };
}
