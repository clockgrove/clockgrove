// test-tier: 1 (30s)
// test-reason: Starts a server
// test-seconds: 6
// test-claim: PNG responses overtake real MP3 mixes and a full desk refuses more clips.
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { assetgroveMixer } from "@clockgrove/media-factory/adapters/assetgrove.js";
import { createPictures, createSounds, readLook } from "@clockgrove/media-factory/picture/index.js";
import { expect, it, onTestFinished } from "vitest";
import { createDesk } from "../src/desk.js";
import { createDeskServer } from "../src/server.js";
import { tone } from "./radio-desk.js";
import { OWNER_TOKEN, recordedDeps } from "./recorded.js";

it("serves pictures during two mixes and refuses a third clip", async () => {
  const fixtures = new URL("fixtures/pictures/", import.meta.url);
  const look = await readLook(fileURLToPath(new URL("ink/picture", fixtures)));
  const { ada, bo } = JSON.parse(await readFile(new URL("answers.json", fixtures), "utf8"));
  const real = assetgroveMixer();
  const started = Promise.withResolvers<void>();
  let active = 0;
  const bytes = tone(10, 220);
  const beds = new Map(
    ["light.daylight", "light.lantern", "light.dark"].map((key) => [
      key,
      { key, path: `${key}.wav`, bytes },
    ]),
  );
  const sounds = await createSounds(
    { ...look!, sounds: beds },
    {
      ...real,
      async mix(...args) {
        const result = real.mix(...args);
        if (++active === 2) started.resolve();
        try {
          return await result;
        } finally {
          active--;
        }
      },
    },
  );
  const recorded = await recordedDeps("clear");
  const desk = await createDesk(recorded.deps);
  const server = createDeskServer(desk, {
    ownerToken: OWNER_TOKEN,
    pictures: createPictures(look),
    sounds: sounds!,
  });
  onTestFinished(async () => {
    server.closeAllConnections();
    server.close();
    await desk.close();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const first = await recorded.worldPass("picture ambient_sound");
  const second = await recorded.worldPass("picture ambient_sound", "player-8");
  async function post(route: string, answer: unknown, pass = first) {
    const response = await fetch(url + route, {
      method: "POST",
      headers: { authorization: `Bearer ${pass}`, "content-type": "application/json" },
      body: JSON.stringify(route === "/pictures" ? { answer, format: "png" } : { answer }),
    });
    return { status: response.status, body: await response.json() };
  }
  const clips = Promise.all([post("/sounds", ada[1]), post("/sounds", bo[0], second)]);
  await Promise.race([started.promise, clips]);
  const [picture, other, busy] = await Promise.all([
    post("/pictures", ada[1]),
    post("/pictures", bo[0], second),
    post("/sounds", ada[0]),
  ]);
  const during = active;
  for (const clip of await clips)
    expect(clip).toMatchObject({
      status: 200,
      body: { type: "audio/mpeg", audio: expect.any(String) },
    });
  for (const png of [picture, other])
    expect(png).toMatchObject({
      status: 200,
      body: { type: "image/png", image: expect.any(String) },
    });
  expect(during).toBe(2);
  expect(busy).toEqual({ status: 429, body: { error: "busy" } });
});
