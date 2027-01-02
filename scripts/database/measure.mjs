import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { maxima, printWork } from "../database-work.mjs";
import { ownedSubprocess } from "../lib/subprocess.mjs";
import { databaseWorkSink } from "./test-context.mjs";

// Global setup and database scripts run outside a Vitest case.
const setup = new Map();
let identity;
function setupWork(kind, name, trips) {
  if (!setup.size) {
    const directory = process.env.CLOCKGROVE_TEST_TIMINGS_DIR;
    identity = process.env.CLOCKGROVE_DATABASE_CASE
      ? JSON.parse(process.env.CLOCKGROVE_DATABASE_CASE)
      : {
          file: process.env.VITEST
            ? "vitest setup"
            : path.relative(
                path.resolve(import.meta.dirname, "../.."),
                process.argv[1] ?? "database",
              ),
          test: "setup",
        };
    process.once("exit", () => {
      const work = maxima([...setup.values()]);
      printWork(work);
      if (directory)
        writeFileSync(path.join(directory, `work-${randomUUID()}.json`), JSON.stringify(work));
    });
  }
  const prior = setup.get(name);
  if (!prior || trips > prior.trips) setup.set(name, { ...identity, kind, name, trips });
}

// Keep the fixture's transport. A trust-authenticated abstract socket must
// never acquire a TCP listener. Only disposable local fixtures are measured.
export async function databaseCommand(executable, args, command) {
  const { work, ...options } = command;
  const tool = path.basename(executable);
  const env = options.env;
  const host = env?.PGHOST;
  const socket = host?.startsWith("@clockgrove-");
  const sink = databaseWorkSink();
  if (
    !["psql", "pg_dump"].includes(tool) ||
    (!sink && !process.env.CLOCKGROVE_TEST_TIMINGS_DIR && !process.env.VITEST) ||
    (!socket && host !== "127.0.0.1") ||
    !env.PGPORT ||
    args.includes("--version")
  )
    return ownedSubprocess(executable, args, options);
  const [{ distantDatabase }, { wire }] = await Promise.all([
    import("../../packages/testkit/src/database-distance.ts"),
    import("../../packages/testkit/src/round-trips.ts"),
  ]);
  const proxy = `@clockgrove-${randomUUID()}`;
  const address = (dir) => `\0${dir.slice(1)}/.s.PGSQL.${env.PGPORT}`;
  let trips = 0;
  const relay = await distantDatabase(
    socket ? { upstream: address(host), listen: address(proxy) } : Number(env.PGPORT),
    { delayMs: 0, sent: wire(undefined, () => trips++) },
  );
  try {
    return await ownedSubprocess(executable, args, {
      ...options,
      env: {
        ...env,
        ...(socket
          ? { PGHOST: proxy }
          : { PGPORT: String(relay.port), PGSSLMODE: "disable", PGGSSENCMODE: "disable" }),
      },
    });
  } finally {
    await relay.close();
    const operation =
      work ??
      (args.includes("--schema-only")
        ? "schema"
        : args.includes("--data-only")
          ? "data"
          : args.includes("--single-transaction")
            ? "transaction"
            : args.includes("--command")
              ? "query"
              : "file");
    (sink ?? setupWork)("command", `${tool} ${operation}`, trips);
  }
}
