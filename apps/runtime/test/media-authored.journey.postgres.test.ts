// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 20
// test-claim: A guest who views or plays a thing whose author gave its file gets all its words and the picture or sound
//  itself over /mcp, in the shared space and a private world; nobody gets the file or a sign of it before, or without
//  that player's own credential.
// Issue 2227. Real dev:world (PostgreSQL, workerd, HTTP and /mcp) and the real media desk's server on loopback, its files in memory.
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it, onTestFinished } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import { type LocalDatabaseFixture, type LocalWorldReady, runLocalWorld } from "../local/world.js";
import {
  authoredLighthouse,
  authorsFiles,
  FILMED,
  PAINTED,
  TAPED,
  temporary,
} from "./authored-pack.js";
import { eventClient, poster } from "./guest-shared-world.js";

// biome-ignore lint/suspicious/noExplicitAny: answers are read by the shape each assertion expects.
type Body = Record<string, any>;

it("gives the author's picture or sound with its words to whoever viewed or played it, and to nobody else", async () => {
  const files = await authorsFiles();
  const base64 = (assetId: string) => Buffer.from(files[assetId]!).toString("base64");
  const types: Record<string, string> = {
    "asset.moons": "image/jpeg",
    "asset.tide": "audio/mp4",
    "asset.gull": "video/mp4",
  };
  let open = true;
  const pack = await authoredLighthouse(files);
  const games = await temporary("authored-games");
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const stop = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<LocalWorldReady>();
    const running = runLocalWorld(
      {
        database: { fixture, mode: "provision" },
        pack,
        port: 0,
        sessionMs: 5 * 60_000,
        privateGameDirectory: games,
        onRuntimeLog: () => {},
        playerMedia: {
          settings: { providers: { judge: {} }, limitMicrousd: 1, allowanceMicrousd: 1 },
          async asset(id: string) {
            const bytes = files[id];
            return open && bytes
              ? new Response(new Uint8Array(bytes), { headers: { "content-type": types[id]! } })
              : new Response(null, { status: 404 });
          },
        },
      } as Parameters<typeof runLocalWorld>[0],
      ready.resolve,
      stop.promise,
    );
    onTestFinished(async () => {
      stop.resolve();
      await running;
    });
    const live = await Promise.race([ready.promise, running]);
    if (!live) throw new Error("dev:world stopped before ready");
    const { client } = eventClient("media-authored-guest");
    await client.connect(new StreamableHTTPClientTransport(new URL(`${live.origin}/mcp`)));
    onTestFinished(() => client.close());
    /** The picture or sound the last answer carried beside its text. */
    let carried: Body | undefined;
    const tool = async (name: string, args: Body): Promise<Body> => {
      const result = await client.callTool({ name, arguments: args });
      const [first, ...more] = result.content as { type: string; text: string }[];
      carried = more.find(({ type }) => type !== "text");
      // Where the pack keeps its files is told to nobody.
      expect(JSON.stringify(result)).not.toContain("hidden-");
      return JSON.parse(first!.text);
    };
    const post = poster(live.origin);
    const base = { version: 1, ...live.scope };
    const request = (event: string, presents = "both") => ({ ...base, event, presents });
    const file = async (token: string, body: Body) => {
      const response = await post("/v1/runtime/media/file", body, token);
      const bytes = Buffer.from(await response.arrayBuffer()).toString("base64");
      return [response.status, response.headers.get("content-type"), bytes];
    };

    // Before anyone views it: a look and a refused request tell of no picture, asset or words.
    const ada = await tool("shared_join", {});
    const bo = await tool("shared_join", {});
    const seen = JSON.stringify([ada, bo, await tool("shared_look", { token: bo.token })]);
    expect(seen).toContain("Lamp");
    for (const secret of [PAINTED, TAPED, FILMED, "asset."]) expect(seen).not.toContain(secret);
    expect((await file(bo.token, request(crypto.randomUUID())))[0]).toBe(404);
    const byName = { ...request(crypto.randomUUID()), assetId: "asset.moons" };
    expect((await file(bo.token, byName))[0]).toBe(400);

    // The app that shows pictures and plays sound gets the words and the file itself.
    const view = { token: bo.token, target: "beacon.lamp", key: "view-1", presents: "both" };
    const shown = await tool("shared_play", view);
    expect(shown.perceived).toEqual([expect.stringContaining(PAINTED)]);
    const picture = { kind: "picture", words: PAINTED, assetId: "asset.moons" };
    expect(shown.media).toEqual({ ...picture, file: "attached" });
    const photo = { type: "image", mimeType: "image/jpeg", data: base64("asset.moons") };
    expect(carried).toEqual(photo);
    expect((await tool("shared_play", view)).media).toEqual(shown.media);
    expect(carried).toEqual(photo);
    const tape = { token: bo.token, target: "beacon.larder", presents: "sound" };
    const voice = { kind: "voice", words: TAPED, assetId: "asset.tide" };
    expect((await tool("shared_play", tape)).media).toEqual({ ...voice, file: "attached" });
    const recording = { type: "audio", mimeType: "audio/mp4", data: base64("asset.tide") };
    expect(carried).toEqual(recording);

    // In an app that shows only text, the words, as for a thing with no file.
    const text = await tool("shared_play", { ...tape, presents: "text" });
    expect(text.media).toMatchObject({ words: TAPED, reason: expect.any(String) });
    expect(text.media).not.toHaveProperty("file");
    expect(carried).toBeUndefined();

    // A film fits no tool's answer; the client's own request streams it.
    const film = await tool("shared_play", { ...view, key: "film-1", target: "beacon.cistern" });
    const gull = { kind: "video", words: FILMED, assetId: "asset.gull" };
    expect(film.media).toEqual({ ...gull, reason: expect.stringContaining("film") });
    expect(carried).toBeUndefined();
    const streamed = await file(bo.token, request(film.outcome.eventId));
    expect(streamed).toEqual([200, "video/mp4", base64("asset.gull")]);

    // Only the player who viewed it, with their own credential, in an app that shows it.
    const bos = request(shown.outcome.eventId);
    expect(await file(bo.token, bos)).toEqual([200, "image/jpeg", base64("asset.moons")]);
    expect((await file(ada.token, bos))[0]).toBe(404);
    expect((await file("none", bos))[0]).toBe(401);
    expect((await file(bo.token, { ...bos, presents: "text" }))[0]).toBe(403);
    // The internal assets are not exposed as public files.
    for (const address of ["asset", "file", "asset/asset.moons", "0"])
      for (const method of ["GET", "POST"]) {
        const direct = await fetch(`${live.origin}/${address}`, { method });
        expect([401, 404, 405]).toContain(direct.status);
      }

    // The same tool and answer in a private world; its other player opens it by their own view only.
    const cy = await tool("play_start", {});
    expect(cy.world.worldId).not.toBe(live.scope.worldId);
    const di = await tool("play_join", { invitation: cy.invitation });
    const opened = await tool("shared_play", { ...view, token: cy.token });
    expect(opened.media).toEqual(shown.media);
    expect(carried).toEqual(photo);
    const asked = { ...request(opened.outcome.eventId), ...cy.world };
    expect((await file(di.token, asked))[0]).toBe(404);
    expect(await file(cy.token, asked)).toEqual([200, "image/jpeg", base64("asset.moons")]);
    const dis = await tool("shared_play", { ...view, token: di.token });
    expect(dis.media).toEqual(shown.media);
    expect(carried).toEqual(photo);

    // With the desk away, all the words, why, and the id a client with the files plays.
    open = false;
    expect((await tool("shared_play", { ...view, key: "view-2" })).media).toEqual({
      ...picture,
      reason: expect.stringContaining("can't be opened just now"),
    });
    expect(carried).toBeUndefined();
  });
}, 120_000);
