import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { expect, it } from "vitest";
import { writeLighthouseGame } from "../../../packages/simulator/test/fixtures/winnability.js";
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
        const listed = (await events.list()).events;
        const gaps: (string | null)[] = [];
        const subscribe = (name: Name, cursor: string | null = null) =>
          events.subscribe({
            name,
            arguments: name === "game.idle" ? { idleSeconds: 1 } : {},
            delivery: "push",
            cursor,
            onGap: (position) => gaps.push(position),
          });
        credential = player.credential;
        for (const name of names) {
          expect(listed).toContainEqual(
            expect.objectContaining({ name, delivery: expect.arrayContaining(["push"]) }),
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
        const checkpoint = async (name: Name) => {
          const subscription = await subscribe(name);
          const cursor = subscription.cursor;
          await subscription.cancel();
          expect(cursor).not.toBeNull();
          return cursor;
        };
        const started = await checkpoint("game.started");
        const won = await checkpoint("game.won");
        const {
          answer: { gameId },
        } = await call(origin, "", player.credential, {});
        const idle = await checkpoint("game.idle");
        const receive = async (name: Name, cursor: string | null) => {
          const subscription = await subscribe(name, cursor);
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
