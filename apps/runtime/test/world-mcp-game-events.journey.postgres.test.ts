// test-tier: 0
// test-seconds: 9
// test-claim: The local world streams private game starts, idle thresholds and wins through MCP
//   only to the inspecting owner.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { expect, it } from "vitest";
import { writeLighthouseGame } from "../../../packages/simulator/test/fixtures/winnability.js";
import { openGameStore } from "../local/private-game-store.js";
import { call, serve } from "./private-game-http.js";

it("streams scoped game ids for starts, inactivity and recorded wins to the inspecting owner", async ({
  onTestFinished,
}) => {
  const pack = await mkdtemp(join(tmpdir(), "game-events-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  const when = { kind: "moved", spaceId: "beacon.gallery" };
  await writeLighthouseGame(pack, { points: [{ id: "charts", when }], win: when }, "cyclic");
  let time = 1_000;
  await serve(
    pack,
    async ({ origin, mcpUrl, player, owner, scope }) => {
      const events = new EventsClientExtension();
      const client = new Client(
        { name: "game-reader", version: "1.0.0" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } }, extensions: [events] },
      );
      let credential = owner.credential;
      try {
        await client.connect(
          new StreamableHTTPClientTransport(new URL(mcpUrl), {
            authProvider: { token: async () => credential },
          }),
        );
        const names = ["game.started", "game.won", "game.idle"] as const;
        type Name = (typeof names)[number];
        type Delivery = "push" | "poll";
        const listed = (await events.list()).events;
        const gaps: (string | null)[] = [];
        const subscribe = (name: Name, cursor: string | null = null, delivery: Delivery = "push") =>
          events.subscribe({
            name,
            arguments: name === "game.idle" ? { idleSeconds: 1 } : {},
            delivery,
            cursor,
            onGap: (position) => gaps.push(position),
          });
        credential = player.credential;
        for (const name of names) {
          expect(listed).toContainEqual(
            expect.objectContaining({ name, delivery: expect.arrayContaining(["push", "poll"]) }),
          );
          await expect(subscribe(name)).rejects.toMatchObject({
            data: {
              status: 403,
              text: JSON.stringify({
                jsonrpc: "2.0",
                id: null,
                error: { code: -32600, message: "authorization_refused" },
              }),
            },
          });
        }
        credential = owner.credential;
        const checkpoint = async (name: Name, delivery: Delivery = "push") => {
          const subscription = await subscribe(name, null, delivery);
          const cursor = subscription.cursor;
          await subscription.cancel();
          expect(cursor).not.toBeNull();
          return cursor;
        };
        const started = await checkpoint("game.started");
        const won = await checkpoint("game.won");
        const polled = await checkpoint("game.won", "poll");
        const {
          answer: { gameId },
        } = await call(origin, "", player.credential, {});
        const idle = await checkpoint("game.idle");
        const receive = async (name: Name, cursor: string | null, delivery: Delivery = "push") => {
          const subscription = await subscribe(name, cursor, delivery);
          try {
            const event = await subscription[Symbol.asyncIterator]().next();
            expect(event.done).toBe(false);
            expect(event.value.data).toEqual({ gameId, ...scope });
            expect(gaps).toEqual([]);
            return { eventId: event.value.eventId, timestamp: event.value.timestamp };
          } finally {
            await subscription.cancel();
          }
        };
        await receive("game.started", started);
        // Only the original game has crossed the threshold, outside the newest list page.
        time += 500;
        for (let i = 0; i < 100; i++) await call(origin, "", player.credential, {});
        time += 500;
        expect((await receive("game.idle", idle)).timestamp).toBe(new Date(time).toISOString());
        time += 1;
        expect(
          await call(origin, `/${gameId}/act`, player.credential, { kind: "move", exit: "north" }),
        ).toMatchObject({ turn: 1, outcome: "won" });
        const victory = await receive("game.won", won);
        expect(victory.timestamp).toBe(new Date(time).toISOString());
        expect(await receive("game.won", polled, "poll")).toEqual(victory);
        time += 1;
        expect(await call(origin, `/${gameId}`, player.credential)).toMatchObject({
          outcome: "won",
        });
        expect(await receive("game.won", won)).toEqual(victory);
        time += 1;
        expect(await call(origin, `/${gameId}/undo`, player.credential, {})).toMatchObject({
          turn: 0,
        });
        expect(await receive("game.won", won)).toEqual(victory);
      } finally {
        await client.close();
      }
    },
    () => time,
  );
});

it("reports only future idle crossings for retained games predating activity tracking", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), "retained-games-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  let time = 1_500;
  const open = () => openGameStore(directory, () => time);
  open().close();
  const db = new DatabaseSync(join(directory, "games.sqlite"));
  onTestFinished(() => db.close());
  db.exec(`
    DROP TABLE game_activity;
    INSERT INTO games (id, owner, state, lifetime_ms, expires_at, started_at, turn, status)
    VALUES ('active', 'player', '{}', 10000, 11000, 500, 1, 'playing'),
           ('finished', 'player', '{}', 10000, 11100, 500, 2, 'won');
  `);
  const store = open();
  const idle = { type: "game.idle", idleSeconds: 1 } as const;
  const { next: after } = store.events("owner", { ...idle, after: null });
  store.close();
  time = 2_200;
  const reopened = open();
  onTestFinished(() => reopened.close());
  const rows = db.prepare("SELECT * FROM game_activity ORDER BY game_id").all();
  expect(rows).toEqual([
    {
      game_id: "active",
      active_at: 1000,
      closed_at: null,
      playing: 1,
      started: 0,
      won: 0,
      sequence: expect.any(Number),
    },
    {
      game_id: "finished",
      active_at: 1100,
      closed_at: null,
      playing: 0,
      started: 0,
      won: 0,
      sequence: expect.any(Number),
    },
  ]);
  const page = reopened.events("owner", { ...idle, after });
  expect(page.events).toEqual([{ gameId: "active", sequence: rows[0]?.sequence, at: 2_000 }]);
  expect(reopened.events("owner", { ...idle, after: page.next }).events).toEqual([]);
  for (const type of ["game.started", "game.won"] as const) {
    expect(
      reopened.events("owner", { type, idleSeconds: null, after: { at: 0, sequence: 0 } }).events,
    ).toEqual([]);
  }
});
