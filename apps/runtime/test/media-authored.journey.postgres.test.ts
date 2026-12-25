// test-tier: 0
// test-seconds: 20
// test-claim: A guest who views or plays a thing whose author gave its file gets all its words and the picture or sound
//  itself over /mcp, in the shared space and a private game; nobody gets the file or a sign of it before, or without
//  that player's own credential.
// Issue 2227. Real dev:world (PostgreSQL, workerd, HTTP and /mcp) and the real media desk's server on loopback.
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it, onTestFinished } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import { readAuthored } from "../../media-desk/src/authored.js";
import { startDesk } from "../../media-desk/test/recorded.js";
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
  const staged = await temporary("authored-staged");
  await writeFile(path.join(staged, "0"), files["asset.moons"]!);
  await writeFile(path.join(staged, "1"), files["asset.tide"]!);
  await writeFile(path.join(staged, "2"), files["asset.gull"]!);
  const index = {
    "asset.moons": { file: "0", type: "image/jpeg" },
    "asset.tide": { file: "1", type: "audio/mp4" },
    "asset.gull": { file: "2", type: "video/mp4" },
  };
  await writeFile(path.join(staged, "index.json"), JSON.stringify(index));
  const desk = await startDesk("clear", { authored: await readAuthored(staged) });
  let open = true;
  const close = async () => {
    if (open) await desk.close();
    open = false;
  };
  onTestFinished(close);
  const pack = await authoredLighthouse(files);
  const games = await temporary("authored-games");
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const stop = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<LocalWorldReady>();
    const { kty, crv, x } = desk.tickets.deskPublicKey;
    const running = runLocalWorld(
      {
        database: { fixture, mode: "provision" },
        pack,
        port: 0,
        sessionMs: 5 * 60_000,
        privateGameDirectory: games,
        onRuntimeLog: () => {},
        mediaDesk: {
          desk: { url: desk.url, publicKey: { kty, crv, x } },
          signingKey: desk.worldSigningKey,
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
    const request = (event: string, presents = "both") => ({
      version: 1,
      ...live.scope,
      event,
      presents,
    });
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
    expect(film.media).toEqual({
      kind: "video",
      words: FILMED,
      assetId: "asset.gull",
      reason: expect.stringContaining("film"),
    });
    expect(carried).toBeUndefined();
    const { eventId } = film.outcome;
    expect(await file(bo.token, request(eventId))).toEqual([
      200,
      "video/mp4",
      base64("asset.gull"),
    ]);

    // Only the player who viewed it, with their own credential, in an app that shows it.
    const bos = request(shown.outcome.eventId);
    expect(await file(bo.token, bos)).toEqual([200, "image/jpeg", base64("asset.moons")]);
    expect((await file(ada.token, bos))[0]).toBe(404);
    expect((await file("none", bos))[0]).toBe(401);
    expect((await file(bo.token, { ...bos, presents: "text" }))[0]).toBe(403);
    // The desk's own address gives it to no one but the world's signature.
    for (const address of ["asset", "file", "asset/asset.moons", "0"])
      for (const method of ["GET", "POST"]) {
        const direct = await fetch(`${desk.url}/${address}`, { method });
        expect([401, 404, 405]).toContain(direct.status);
      }

    // The same tool and answer in a private game; its other player opens it by their own view only.
    const start = await tool("start_game", { name: "Cy" });
    const cy = { gameId: start.gameId, token: start.token };
    const { invitation } = await tool("invite", cy);
    const di = await tool("join_game", { invitation, name: "Di" });
    const played = { action: { kind: "play", objectId: "beacon.lamp" }, presents: "both" };
    expect((await tool("act", { ...cy, ...played })).media).toMatchObject({
      words: PAINTED,
      assetId: "asset.moons",
      file: "attached",
    });
    expect(carried).toEqual(photo);
    const theirs = await fetch(`${live.origin}/v1/private-games/${cy.gameId}/media/file`, {
      method: "POST",
      headers: { authorization: `Bearer ${di.token}` },
      body: JSON.stringify({ version: 1, thing: "beacon.lamp", presents: "both" }),
    });
    expect(theirs.status).toBe(404);
    expect(
      (await tool("act", { ...cy, gameId: cy.gameId, token: di.token, ...played })).media,
    ).toMatchObject({ file: "attached" });

    // With the desk away, all the words, why, and the id a client with the files plays.
    await close();
    expect((await tool("shared_play", { ...view, key: "view-2" })).media).toEqual({
      ...picture,
      reason: expect.stringContaining("can't be opened just now"),
    });
    expect(carried).toBeUndefined();
  });
}, 120_000);
