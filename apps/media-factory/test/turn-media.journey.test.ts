// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 10
// test-claim: Private MCP turns carry only the player's chosen factory media, falling back to words.
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPictures, readLook } from "@clockgrove/media-factory/picture/index.js";
import sharp from "sharp";
import { expect, it, onTestFinished } from "vitest";
import {
  lighthouseSource,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
import { localMedia } from "../../runtime/local/media.js";
import { localWorldSource, privateGameDefinition } from "../../runtime/local/world-pack.js";
import { handleGuestMcpRequest } from "../../runtime/src/guest-mcp.js";
import { durableObjectGameSql, openGameStore } from "../../runtime/src/private-game-store.js";
import { openPrivateGames } from "../../runtime/src/private-games.js";
import { objectStorage } from "../../runtime/test/object-storage.js";
import { recordedFactory } from "../../runtime/test/recorded-factory.js";

it("delivers private turn pictures and clips through MCP and preserves words across refusals", async () => {
  const directory = await mkdtemp(join(tmpdir(), "turn-media-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  await writePack(
    directory,
    await lighthouseSource((policy) => ({
      ...policy,
      entities: policy.entities.map((item) =>
        item.id === "beacon.hammer"
          ? { ...item, media: { kind: "photograph", description: "Two moons." } }
          : item,
      ),
      game: { visitors: { maximum: 2 } },
      allowedMedia: ["picture", "ambient_sound"],
      guestMedia: ["picture", "ambient_sound"],
    })),
  );
  const { definition } = (await privateGameDefinition(await localWorldSource(directory)))!;
  const { tenantId, worldId, timelineId } = definition.state;
  const origin = "https://private.example";
  const storage = objectStorage();
  onTestFinished(() => storage.db.close());
  const store = openGameStore(durableObjectGameSql(storage), Date.now);
  const look = await readLook(
    fileURLToPath(new URL("fixtures/pictures/ink/picture", import.meta.url)),
  );
  const { factory, inputs } = recordedFactory({ clips: true });
  const command = localMedia(undefined, factory.mediaCommand);
  const run: typeof fetch = (input, init) => command(new Request(input, init));
  function serve(dispatch?: typeof fetch, policy = definition.policy) {
    return openPrivateGames({
      scope: { tenantId, worldId, timelineId },
      spaces: policy.spaceDefinitions.map((s) => s.id),
      definition: { ...definition, policy },
      worldId,
      telemetry: {} as never,
      store,
      guest: { issuer: origin + "/private-games", audience: origin },
      issuers: [],
      keys: {},
      environment: "local",
      worldMedia: () =>
        dispatch
          ? {
              settings: { look: factory.mediaFactory.look, files: factory.mediaFactory.files },
              service: { fetch: dispatch },
              retain() {},
              store() {
                throw Error("free command");
              },
            }
          : undefined,
    }).bind(async () => undefined);
  }
  let game = serve(run);
  async function call(name: string, args: object) {
    const response = await handleGuestMcpRequest(
      new Request(origin + "/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
      { ownOrigin: origin, games: (request) => game.fetch(request) },
    );
    if (!(response instanceof Response)) throw Error("not a guest tool");
    const { result } = (await response.json()) as {
      result: {
        content: { type: string; text?: string; mimeType?: string; data?: string }[];
        structuredContent: Record<string, unknown> & { answer: { guestId: string } };
        isError?: boolean;
      };
    };
    return result;
  }
  const { gameId, token, answer } = (await call("start_game", { name: "Ada" })).structuredContent;
  const ada = { gameId, token };
  const both = { ...ada, presents: "both" };
  expect((await call("look", both)).content).toHaveLength(1);
  expect(
    (await call("turn_media", { ...ada, pictures: true, sound: true })).structuredContent,
  ).toEqual({ pictures: true, sound: true });
  const played = await call("act", {
    ...both,
    action: { kind: "pickup", objectId: "beacon.hammer" },
    key: "one",
  });
  expect(played.structuredContent).toMatchObject({ gameId, guestId: answer.guestId, turn: 1 });
  expect(played.content.map((c) => c.type)).toEqual(["text", "text", "image", "text", "audio"]);
  expect(played.content[1]?.text).toContain("Picture description: You are in");
  expect(played.content[1]?.text).toContain("You carry: Hammer");
  expect(played.content[2]?.mimeType).toBe("image/png");
  const drawing = createPictures(look).picture(played.structuredContent);
  if (!drawing || typeof drawing === "string") throw Error("expected a drawing");
  expect(played.content[1]?.text).toBe(`Picture description: ${drawing.alt}`);
  const image = sharp(Buffer.from(played.content[2]!.data!, "base64"));
  const original = sharp(Buffer.from(drawing.svg));
  const { width, height } = await original.metadata();
  expect(await image.metadata()).toMatchObject({ format: "png", width, height });
  expect(width).toBe(640);
  expect((await image.stats()).channels[0]!.min).toBeLessThan(255);
  expect((await image.raw().toBuffer()).equals(await original.raw().toBuffer())).toBe(true);
  expect(played.content[3]?.text).toContain("Clip transcript: You are in");
  expect(played.content[4]?.mimeType).toBe("audio/mpeg");
  expect(Buffer.from(played.content[4]!.data!, "base64").length).toBeGreaterThan(1000);
  expect(JSON.stringify(played)).not.toContain("https://factory");
  expect(JSON.stringify(played)).not.toContain("mediaPass");
  const text = await call("act", {
    ...ada,
    action: { kind: "pickup", objectId: "beacon.hammer" },
    key: "one",
  });
  expect(text.content.every((c) => c.type === "text")).toBe(true);
  expect(text.content).toEqual(
    expect.arrayContaining([played.content[0], played.content[1], played.content[3]]),
  );
  const pictures = await call("look", { ...ada, presents: "pictures" });
  expect(pictures.content.map((c) => c.type)).toEqual(["text", "text", "image", "text", "text"]);
  expect(pictures.content[3]?.text).toContain("Clip transcript: You are in");
  for (const action of [
    { kind: "status", characterId: answer.guestId },
    { kind: "inventory", characterId: answer.guestId },
    { kind: "examine", objectId: "beacon.hammer" },
  ]) {
    const read = await call("act", { ...both, action });
    expect(read.structuredContent).toMatchObject({ turn: 1, observation: expect.any(String) });
    expect(read.content.map((c) => c.type)).toEqual(["text", "text", "image", "text", "audio"]);
  }
  const photo = { ...both, action: { kind: "play", objectId: "beacon.hammer" }, key: "photo" };
  for (const result of [await call("act", photo), await call("act", photo)]) {
    expect(result.structuredContent.media).toMatchObject({
      words: "Two moons.",
      reason: expect.any(String),
    });
    expect(result.content.map((c) => c.type)).toEqual(["text", "text", "image", "text", "audio"]);
  }
  const { invitation } = (await call("invite", ada)).structuredContent;
  const bo = (await call("join_game", { invitation, name: "Bo" })).structuredContent;
  expect((await call("look", { ...both, token: bo.token })).content).toHaveLength(1);
  expect((await call("turn_media", { ...ada, token: "invalid", pictures: false })).isError).toBe(
    true,
  );
  const other = (await call("start_game", {})).structuredContent;
  expect((await call("look", { ...both, token: other.token })).isError).toBe(true);
  const words = await call("look", both);
  expect(words.content.map((c) => c.type)).toEqual(["text", "text", "image", "text", "audio"]);
  expect(inputs.at(-1)?.answer).toMatchObject({ guestId: answer.guestId, gameId });
  async function unavailable() {
    const result = await call("look", both);
    expect(result.content[0]).toEqual(words.content[0]);
    expect(result.content.slice(1)).toEqual([
      { type: "text", text: expect.stringContaining("Picture unavailable") },
      { type: "text", text: expect.stringContaining("Sound clip unavailable") },
    ]);
    return result.content
      .map((c) => c.text)
      .slice(1)
      .join(" ");
  }
  game = serve(run, { ...definition.policy, allowedMedia: ["picture"], guestMedia: [] });
  const refused = await unavailable();
  expect(refused).toContain("hasn't given");
  expect(refused).toContain("doesn't offer");
  game = serve();
  expect(await unavailable()).toContain("Media is off");
  game = serve(async () => new Response(null, { status: 402 }));
  expect(await unavailable()).toContain("budget");
  const stalled = createServer();
  await new Promise<void>((resolve) => stalled.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    stalled.closeAllConnections();
    stalled.close();
  });
  game = serve((_, init) =>
    fetch("http://127.0.0.1:" + (stalled.address() as AddressInfo).port, init),
  );
  const start = Date.now();
  await unavailable();
  expect(Date.now() - start).toBeLessThan(3000);
  stalled.closeAllConnections();
  await new Promise<void>((resolve) => stalled.close(() => resolve()));
  await unavailable();
  game = serve(run);
  await call("turn_media", { ...ada, pictures: false });
  expect((await call("look", both)).content.map((c) => c.type)).toEqual(["text", "text", "audio"]);
  await call("turn_media", { ...ada, sound: false });
  expect((await call("look", both)).content).toHaveLength(1);
  const joined = { gameId, token: bo.token };
  expect((await call("turn_media", { ...joined, pictures: true })).structuredContent).toEqual({
    pictures: true,
    sound: false,
  });
  expect((await call("leave_game", joined)).isError).toBeFalsy();
  expect((await call("look", { ...joined, presents: "both" })).isError).toBe(true);
  expect((await call("turn_media", { ...joined, pictures: true })).isError).toBe(true);
});
