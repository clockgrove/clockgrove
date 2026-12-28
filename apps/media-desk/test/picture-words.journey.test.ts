import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { decodePrivateGameAnswer } from "@clockgrove/client";
import { createPictures, readLook } from "@clockgrove/media-factory/picture/index.js";
import { expect, it, vi } from "vitest";
import { createDesk } from "../src/desk.js";
import { createDeskServer } from "../src/server.js";
import { MediaDeskPictures } from "./media-pictures.js";
import { OWNER_TOKEN, recordedDeps } from "./recorded.js";

const refused = { allowed: false, reason: "world_disallows" } as const;
const NO_MEDIA = {
  picture: refused,
  ambient_sound: refused,
  voice: refused,
  comic_strip: refused,
  gazette: refused,
  video: refused,
} as const;

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const answers = JSON.parse(await readFile(here("fixtures/pictures/answers.json"), "utf8")) as {
  ada: unknown[];
};
const before = decodePrivateGameAnswer(answers.ada[0]);
const answer = decodePrivateGameAnswer(answers.ada[1]);

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const close = (server: Server) =>
  new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });

it("hands back the words at once and the picture on its own, which a slow, down or switched-off desk never holds up", async () => {
  const recorded = await recordedDeps("clear");
  const desk = await createDesk(recorded.deps);
  const pictures = createPictures(await readLook(here("fixtures/pictures/ink/picture")));
  const working = createDeskServer(desk, { ownerToken: OWNER_TOKEN, pictures });
  // The latest Settings read allowed pictures and carried the world's pass.
  const settings = {
    media: { ...NO_MEDIA, picture: { allowed: true } },
    mediaPass: await recorded.worldPass("picture"),
  } as const;
  const client = new MediaDeskPictures({ deskUrl: await listen(working) });
  client.useSettings(settings);
  const turn = client.turn(answer, before);
  expect(turn.answer).toBe(answer);
  const picture = await turn.picture;
  expect(picture?.svg).toMatch(/^<svg /u);
  expect(picture?.alt).toMatch(/^You are in Lighthouse hall, in daylight\./u);
  await close(working);
  await desk.close();

  // A desk that takes the request and never answers: the words are there, the picture gives up.
  const hanging = createServer(() => undefined);
  const slow = new MediaDeskPictures({ deskUrl: await listen(hanging), waitMs: 300 });
  slow.useSettings(settings);
  const started = performance.now();
  const waiting = slow.turn(answer, before);
  expect(waiting.answer).toBe(answer);
  expect(performance.now() - started).toBeLessThan(50);
  let settled = false;
  void waiting.picture.then(() => {
    settled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(settled).toBe(false);
  expect(await waiting.picture).toBeNull();
  await close(hanging);

  // A desk that is down: nothing listens on its port.
  const gone = createServer();
  const goneUrl = await listen(gone);
  await close(gone);
  const downClient = new MediaDeskPictures({ deskUrl: goneUrl });
  downClient.useSettings(settings);
  const down = downClient.turn(answer, before);
  expect(down.answer).toBe(answer);
  expect(await down.picture).toBeNull();

  // Media off: no desk named, no request made.
  const fetch = vi.fn<typeof globalThis.fetch>();
  for (const deskUrl of [undefined, null, ""]) {
    const offClient = new MediaDeskPictures({ deskUrl, fetch });
    offClient.useSettings(settings);
    const off = offClient.turn(answer);
    expect(off.answer).toBe(answer);
    expect(await off.picture).toBeNull();
  }
  expect(fetch).not.toHaveBeenCalled();
});
