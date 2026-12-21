import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { writeLighthouseGame } from "../../../packages/simulator/test/fixtures/winnability.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { migrationArguments } from "../../../scripts/ci/deploy.mjs";
import {
  needsOwnDatabaseServer,
  psql,
  psqlQuery,
  repositoryRoot,
  scramVerifier,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { upgradedInPlaceNotice } from "../../../scripts/database/migrate.mjs";
import { type LocalWorldReady, runLocalWorld } from "../local/world.js";
import { call } from "./private-game-http.js";

needsOwnDatabaseServer(
  "the deploy's database step logs in as clockgrove_migrator, a cluster-wide role",
);

/** The next release's db/: one upgrade adding a column and an index, and its baseline to match. */
async function nextRelease(directory: string) {
  await cp(join(repositoryRoot, "db"), directory, { recursive: true });
  const index =
    "CREATE INDEX command_receipts_upgrade_note ON clockgrove.command_receipts (tenant_id, upgrade_note);\n";
  await writeFile(
    join(directory, "upgrades/0001-command-receipt-notes.sql"),
    `ALTER TABLE clockgrove.command_receipts ADD COLUMN upgrade_note text;\n${index}`,
  );
  const baseline = join(directory, "schema/03_journal.sql");
  const text = await readFile(baseline, "utf8");
  const end = text.indexOf("\n);", text.indexOf("CREATE TABLE clockgrove.command_receipts ("));
  await writeFile(
    baseline,
    `${text.slice(0, end)},\n    upgrade_note text${text.slice(end)}\n${index}`,
  );
}

async function post(url: string, credential: string, body: object) {
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    body: (await response.json()) as {
      entries?: { spaceId: string }[];
      journalHead?: string;
      events?: unknown[];
    },
  };
}

// The deploy's database step, its exact command as clockgrove_migrator, given the next release's
// db/, then a newly published Worker; that Worker's routes read the same data back.
it("keeps a world's private games, journal and player data through the next release's schema upgrade", async () => {
  const pack = await mkdtemp(join(tmpdir(), "upgrade-world-"));
  const next = await mkdtemp(join(tmpdir(), "upgrade-db-"));
  const stop = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<LocalWorldReady>();
  let database:
    | {
        tools: { psql: string };
        environment: Record<string, string>;
        redeploy: () => Promise<string>;
      }
    | undefined;
  let running: Promise<unknown> = Promise.resolve();
  try {
    await nextRelease(next);
    await writeLighthouseGame(
      pack,
      { points: [], win: { kind: "moved", spaceId: "beacon.tower" } },
      "cyclic",
    );
    running = runLocalWorld(
      {
        pack,
        privateGameDirectory: join(pack, "state"),
        spendCapMicrousd: 10_000,
        port: 0,
        sessionMs: 5 * 60_000,
        onDatabase: (admin) => {
          database = admin;
        },
      },
      ready.resolve,
      stop.promise,
      "fixture-gateway-key",
    );
    const world = await Promise.race([
      ready.promise,
      running.then(() => {
        throw new Error("Stopped before ready");
      }),
    ]);
    const { origin, owner, player, scope } = world;
    const { tools, environment, redeploy } = database!;
    const query = async (sql: string) => (await psqlQuery(tools, environment, sql)).trim();
    const rows = () =>
      query(
        "SELECT (SELECT count(*) FROM clockgrove.events) || '|' || (SELECT count(*) FROM clockgrove.command_receipts)",
      );

    const { answer } = await call(origin, "", player.credential, {});
    const game = `/${answer.gameId}`;
    const act = (at: string, exit: string) =>
      call(at, `${game}/act`, player.credential, { kind: "move", exit });
    expect(await act(origin, "north")).toMatchObject({ turn: 1, outcome: "playing" });
    // A simulated ten minutes journals the pack's rules (weather) in PostgreSQL.
    const advance = (at: string) =>
      post(`${at}/v1/runtime/clock/advance`, owner.credential, { ...scope, spanMs: 600_000 });
    expect((await advance(origin)).status).toBe(200);
    const reads = async (at: string) => ({
      game: await call(at, game, player.credential),
      journal: await call(at, `${game}/journal`, player.credential),
      directory: await post(`${at}/v1/runtime/world-directory`, player.credential, {
        version: 1,
      }),
      ledger: await post(`${at}/v1/runtime/journal`, owner.credential, {
        schemaVersion: 1,
        ...scope,
      }),
    });
    const before = await reads(origin);
    const counts = await rows();
    const [events, receipts] = counts.split("|").map(Number);
    expect(events).toBeGreaterThan(0);
    expect(receipts).toBeGreaterThan(0);
    expect(before.game).toMatchObject({ turn: 1, look: { name: "Chart gallery" } });
    expect(before.journal.journal.at(-1)).toEqual({
      kind: "action",
      action: { kind: "move", exit: "north" },
      place: "Chart gallery",
    });
    expect(before.directory.body.entries?.map(({ spaceId }) => spaceId)).toEqual([
      "beacon.gallery",
      "beacon.hall",
      "beacon.store",
      "beacon.tower",
    ]);
    expect(before.ledger.status).toBe(200);
    expect(before.ledger.body.events?.length).toBeGreaterThan(0);

    await psql(
      tools,
      environment,
      `ALTER ROLE clockgrove_migrator LOGIN;
       ${environment.PGPASSWORD === undefined ? "" : `ALTER ROLE clockgrove_migrator PASSWORD '${scramVerifier(environment.PGPASSWORD)}';`}`,
    );
    const [script, ...args] = migrationArguments("production");
    const deployed = await promisify(execFile)(
      process.execPath,
      [script!, ...args, `--db=${next}`],
      { env: { ...environment, PGUSER: "clockgrove_migrator" }, encoding: "utf8" },
    );
    expect(deployed.stdout.trim()).toBe(upgradedInPlaceNotice(0, 1));
    // Then, as the deploy does, a new Worker is published: the running one is disposed, and the new
    // one reopens the private-game store and Durable Object storage from disk.
    const published = await redeploy();

    expect(await reads(published)).toEqual(before);
    expect(await rows()).toBe(counts);
    expect(
      await query(
        `SELECT (SELECT string_agg(version || ':' || upgrade, ',' ORDER BY version) FROM clockgrove_schema.upgrades)
         || '|' || (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'clockgrove'
                    AND table_name = 'command_receipts' AND column_name = 'upgrade_note')`,
      ),
    ).toBe("0:baseline,1:0001-command-receipt-notes.sql|1");
    expect(await act(published, "south")).toMatchObject({
      turn: 2,
      look: { name: "Lighthouse hall" },
    });
    expect((await advance(published)).status).toBe(200);
    const [laterEvents, laterReceipts] = (await rows()).split("|").map(Number);
    expect(laterEvents).toBeGreaterThan(events!);
    expect(laterReceipts).toBeGreaterThan(receipts!);
  } finally {
    stop.resolve();
    await running;
    await rm(pack, { recursive: true, force: true });
    await rm(next, { recursive: true, force: true });
  }
}, 240_000);
