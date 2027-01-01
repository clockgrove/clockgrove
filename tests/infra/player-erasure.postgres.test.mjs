// test-tier: 1
// test-seconds: 3
// test-claim: Erasure verification discovers installed tables and runtime stores and detects residual words, identifiers and binary files.
// test-reason: Requires the migrated PostgreSQL catalog, forced RLS and real filesystem reads.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import { localGuests } from "../../apps/runtime/local/living-guests.ts";
import { deploymentSurface } from "../../infra/check-configuration.mjs";
import { applyMigrations, psql, withDisposableDatabase } from "../../scripts/database/lib.mjs";
import { playerStores, scanPlayerData } from "../../scripts/database/player-data.mjs";

it("finds unreviewed stores and player data outside the original schema", async () => {
  const source = await readFile(
    new URL("../../apps/runtime/src/cloudflare-entry.ts", import.meta.url),
    "utf8",
  );
  const { manifest } = deploymentSurface(source);
  const stores = (await readFile(new URL("./player-stores.txt", import.meta.url), "utf8"))
    .trim()
    .split("\n");
  expect.soft(playerStores(manifest, source)).toEqual(stores);
  const reviewed = (await readFile(new URL("./player-tables.txt", import.meta.url), "utf8"))
    .trim()
    .split("\n");
  const root = await mkdtemp(path.join(tmpdir(), "player-files-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "copies"));
  const visitors = path.join(root, "visitors.sqlite");
  localGuests(root, Date.now, {
    scope: { tenantId: "tenant", worldId: "town", timelineId: "main" },
    spaces: ["square"],
    keys: {},
    issuers: [],
    policy: { sharedGuests: true },
  }).close();
  const sqlite = [
    "ended_tokens",
    "guest_actions",
    "guest_passes",
    "homes",
    "private_generation",
    "revoked",
    "signing",
  ];
  const media = Buffer.from([0xff, 0x00, 0x81, 0xca, 0xfe, 0x09]);
  const markers = ["visitor-fixture-3569", 'O\'Brien said "fern"', media, "path\\fern\nnext line"];
  await withDisposableDatabase(async (database) => {
    const { tools, environment } = database;
    await applyMigrations(tools, environment);
    const scan = () => scanPlayerData(database, { objects: root }, markers);
    expect(await scan()).toEqual({
      sqlite,
      tables: reviewed,
      matchingTables: [],
      files: { objects: 0 },
    });
    await psql(
      tools,
      environment,
      `
      INSERT INTO clockgrove_management.principals (principal_id) VALUES ('visitor-fixture-3569');
      CREATE TABLE public.commands (command_bytes bytea);
      INSERT INTO public.commands VALUES (
        convert_to(json_build_object('words', 'O''Brien said "fern"')::text, 'UTF8')
      );
      CREATE TABLE public.encoded (attachment text);
      INSERT INTO public.encoded VALUES ('_wCByv4J');
      CREATE TABLE public.extra (comment jsonb);
      INSERT INTO public.extra VALUES (jsonb_build_object('words', 'O''Brien said "fern"'));
      CREATE TABLE public.recordings (data bytea);
      INSERT INTO public.recordings VALUES (decode('ff0081cafe09','hex'));
    `,
    );
    const guest = new DatabaseSync(visitors);
    try {
      guest.exec("CREATE TABLE unexpected (words TEXT)");
      guest.prepare("INSERT INTO unexpected VALUES (?)").run(markers[1]);
    } finally {
      guest.close();
    }
    await writeFile(path.join(root, "copies", "unknown"), media);
    await writeFile(path.join(root, "visitor-fixture-3569"), "other");
    await writeFile(
      path.join(root, "copies", "receipt.json"),
      JSON.stringify({ words: markers[1] }),
    );
    await writeFile(
      path.join(root, "copies", "message.json"),
      JSON.stringify({ words: markers[3] }),
    );
    await writeFile(path.join(root, "copies", "attachment"), "_wCByv4J");
    expect(await scan()).toEqual({
      sqlite: [...sqlite, "unexpected"],
      tables: [
        ...reviewed,
        "public.commands",
        "public.encoded",
        "public.extra",
        "public.recordings",
      ],
      matchingTables: [
        "clockgrove_management.principals",
        "public.commands",
        "public.encoded",
        "public.extra",
        "public.recordings",
      ],
      files: { objects: 6 },
    });
  });
});
