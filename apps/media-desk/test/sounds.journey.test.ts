// Issue 1948: ten seconds of sound tell a returning player how their world is. The look file says
// which sound stands for which fact; the desk picks them from the picture's record and Assetgrove's
// published library mixes them. All offline, on 127.0.0.1, with tones the test writes itself.
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodePrivateGameAnswer } from "@clockgrove/client";
import { assetgroveMixer } from "@clockgrove/media-factory/adapters/assetgrove.js";
import {
  createPictures,
  createSounds,
  LookError,
  readLook,
  SoundError,
  type Sounds,
} from "@clockgrove/media-factory/picture/index.js";
import type { Mixer } from "@clockgrove/media-factory/ports.js";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createDesk } from "../src/desk.js";
import { createDeskServer } from "../src/server.js";
import { MediaDeskSounds } from "./media-sounds.js";
import { OWNER_TOKEN, recordedDeps } from "./recorded.js";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const ink = here("fixtures/pictures/ink/picture");
const answers = JSON.parse(await readFile(here("fixtures/pictures/answers.json"), "utf8")) as {
  ada: unknown[];
  bo: unknown[];
};
const [ada0, ada1] = answers.ada;
const [bo0] = answers.bo;

/** A 24 kHz mono 16-bit tone, written here so no sound file is committed. */
function tone(seconds: number, hertz: number): Uint8Array {
  const rate = 24_000;
  const frames = Math.round(seconds * rate);
  const out = Buffer.alloc(44 + frames * 2);
  out.write("RIFF", 0);
  out.writeUInt32LE(36 + frames * 2, 4);
  out.write("WAVEfmt ", 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36);
  out.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++)
    out.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * hertz * i) / rate)), 44 + i * 2);
  return new Uint8Array(out);
}

const TONES: Record<string, Uint8Array> = {
  "light.daylight": tone(10, 220),
  "light.lantern": tone(10, 330),
  "light.dark": tone(10, 110),
  new: tone(1, 880),
  "person.visitor": tone(1, 660),
  "person.inhabitant": tone(1, 990),
  // Only Bo ever perceives the axe: Ada must never hear it.
  "thing:visitor-object-9": tone(1.5, 1320),
  "thing:beacon.glass": tone(0.5, 1760),
};
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const AXE = sha(TONES["thing:visitor-object-9"] as Uint8Array);

/** The ink look file in a fresh directory, with these sounds added to it. */
async function lookWith(sounds: Record<string, Uint8Array> | undefined): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "look-"));
  await cp(ink, dir, { recursive: true });
  if (sounds === undefined) return dir;
  const look = JSON.parse(await readFile(join(dir, "look.json"), "utf8"));
  look.sounds = {};
  for (const [key, bytes] of Object.entries(sounds)) {
    const file = `${key.replace(/[^a-z0-9.-]/giu, "-")}.wav`;
    await writeFile(join(dir, file), bytes);
    look.sounds[key] = file;
  }
  await writeFile(join(dir, "look.json"), JSON.stringify(look));
  return dir;
}

/** The real mixer, recording the bytes of every file each mix was given. */
function watchedMixer() {
  const real = assetgroveMixer();
  const mixed: string[][] = [];
  const mixer: Mixer = {
    seconds: real.seconds,
    cut: real.cut,
    mix(parts, files, options) {
      mixed.push(parts.map(({ file }) => sha(files.get(file) as Uint8Array)));
      return real.mix(parts, files, options);
    },
  };
  return { mixer, mixed };
}

const refused = { allowed: false, reason: "world_disallows" } as const;
const NO_MEDIA = {
  picture: refused,
  ambient_sound: refused,
  voice: refused,
  comic_strip: refused,
  gazette: refused,
  video: refused,
} as const;

let recorded: Awaited<ReturnType<typeof recordedDeps>>;
let desk: Awaited<ReturnType<typeof createDesk>>;
const servers: Server[] = [];
beforeAll(async () => {
  recorded = await recordedDeps("clear");
  desk = await createDesk(recorded.deps);
});
afterAll(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await desk.close();
});

async function serve(sounds: Sounds | undefined): Promise<string> {
  const server = createDeskServer(desk, {
    ownerToken: OWNER_TOKEN,
    ...(sounds === undefined ? {} : { sounds }),
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function post(url: string, pass: string, body: unknown) {
  const response = await fetch(`${url}/sounds`, {
    method: "POST",
    headers: { authorization: `Bearer ${pass}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

it("mixes ten seconds from the picture's record and the look file's sounds alone, the same clip every time, with each fact in the transcript", async () => {
  const look = await readLook(await lookWith(TONES));
  const { mixer, mixed } = watchedMixer();
  const sounds = await createSounds(look, mixer);
  const url = await serve(sounds);
  const pass = await recorded.worldPass("ambient_sound");

  // The pass must name ambient sound: a picture pass mixes nothing.
  expect((await post(url, await recorded.worldPass("picture"), { answer: ada1 })).status).toBe(403);
  expect(mixed).toEqual([]);

  const first = await post(url, pass, { answer: ada1, before: ada0 });
  expect(first.status).toBe(200);
  expect(first.body.type).toBe("audio/mpeg");
  expect(first.body.transcript).toEqual([
    { start: 0, end: 10, words: "You are in Lighthouse hall, in daylight." },
    { start: 1, end: 2, words: "With you: Bo (visitor)." },
    { start: 3, end: 3.5, words: "Here: Glass." },
  ]);
  // The record is the picture's own, and the mix was given the look file's sounds and nothing else.
  expect(first.body.view).toEqual(
    JSON.parse(
      JSON.stringify((createPictures(look).picture(ada1, ada0) as { view: unknown }).view),
    ),
  );
  expect(mixed).toEqual([
    [TONES["light.daylight"], TONES["person.visitor"], TONES["thing:beacon.glass"]].map((bytes) =>
      sha(bytes as Uint8Array),
    ),
  ]);
  const audio = Buffer.from(String(first.body.audio), "base64");
  const seconds = await mixer.seconds(new Uint8Array(audio), {
    signal: AbortSignal.timeout(10_000),
  });
  expect(Math.abs(seconds - 10)).toBeLessThan(0.1);

  // The same record gives the same clip.
  const again = await post(url, pass, { answer: ada1, before: ada0 });
  expect(again.body).toEqual(first.body);

  // Something new is heard only when what the player saw before is known, and never when it was.
  const ada2 = { ...(ada0 as object), turn: 1 };
  const cue = async (seen?: string[]) => {
    const heard = await post(url, pass, { answer: ada2, before: ada1, ...(seen && { seen }) });
    return JSON.stringify(heard.body.transcript).includes("New since your last look: Hammer.");
  };
  expect([await cue([]), await cue(), await cue(["beacon.hammer"])]).toEqual([true, false, false]);

  // A look file with sounds gives every light a ten-second bed, and short effects.
  const noBed = { ...TONES };
  delete noBed["light.dark"];
  await expect(readLook(await lookWith(noBed))).rejects.toThrow(LookError);
  const longCue = await readLook(await lookWith({ ...TONES, new: tone(3, 440) }));
  await expect(createSounds(longCue, assetgroveMixer())).rejects.toThrow(SoundError);
});

it("never puts a sound only another visitor could hear in the clip or its transcript", async () => {
  const look = await readLook(await lookWith(TONES));
  const { mixer, mixed } = watchedMixer();
  const url = await serve(await createSounds(look, mixer));
  const pass = await recorded.worldPass("ambient_sound");

  // Bo perceives the axe, so his clip carries it: the planted sound is real.
  const bo = await post(url, pass, { answer: bo0 });
  expect(JSON.stringify(bo.body.transcript)).toMatch(/Axe/u);
  expect(mixed.at(-1)).toContain(AXE);

  // Ada stands in the same hall and never perceives it.
  for (const body of [{ answer: ada1, before: ada0 }, { answer: ada0 }]) {
    const ada = await post(url, pass, body);
    expect(ada.status).toBe(200);
    expect(JSON.stringify(ada.body.transcript)).not.toMatch(/Axe|axe|visitor-object-9/u);
    expect(mixed.at(-1)).not.toContain(AXE);
  }
  // Bo's answer can't be slipped in as Ada's answer before.
  const before = mixed.length;
  expect((await post(url, pass, { answer: ada1, before: bo0 })).status).toBe(400);
  expect(mixed.length).toBe(before);
});

it("sends no sound for a world whose look file has none", async () => {
  const { mixer, mixed } = watchedMixer();
  const seconds = vi.spyOn(mixer, "seconds");
  expect(await createSounds(await readLook(await lookWith(undefined)), mixer)).toBeUndefined();
  expect(await createSounds(undefined, mixer)).toBeUndefined();
  expect(seconds).not.toHaveBeenCalled();

  const url = await serve(undefined);
  const pass = await recorded.worldPass("ambient_sound");
  expect(await post(url, pass, { answer: ada1 })).toEqual({
    status: 404,
    body: { error: "no-sounds" },
  });
  const client = new MediaDeskSounds({ deskUrl: url });
  client.useSettings({ media: { ...NO_MEDIA, ambient_sound: { allowed: true } }, mediaPass: pass });
  expect(await client.message(decodePrivateGameAnswer(ada1)).clip).toBeNull();
  expect(mixed).toEqual([]);
});

it("plays the clip on a return and when the player asks, never on every message", async () => {
  const url = await serve(
    await createSounds(await readLook(await lookWith(TONES)), assetgroveMixer()),
  );
  const pass = await recorded.worldPass("ambient_sound");
  let clock = Date.parse("2026-12-23T09:00:00Z");
  const sent = vi.fn(globalThis.fetch);
  const client = new MediaDeskSounds({ deskUrl: url, fetch: sent, now: () => clock });
  client.useSettings({ media: { ...NO_MEDIA, ambient_sound: { allowed: true } }, mediaPass: pass });
  const answer = decodePrivateGameAnswer(ada1);
  const minute = 60_000;

  // Coming back: the first message brings the clip, and the words come at once.
  const back = client.message(answer);
  expect(back.answer).toBe(answer);
  expect((await back.clip)?.transcript[0]?.words).toBe("You are in Lighthouse hall, in daylight.");

  // Ordinary messages a minute apart: words only, and no request at all.
  for (let i = 0; i < 5; i++) {
    clock += minute;
    expect(await client.message(answer).clip).toBeNull();
  }
  expect(sent).toHaveBeenCalledTimes(1);

  // The player asks.
  clock += minute;
  expect((await client.message(answer, undefined, { asked: true }).clip)?.type).toBe("audio/mpeg");
  clock += minute;
  expect(await client.message(answer).clip).toBeNull();

  // Back after a long while: a return again.
  clock += 45 * minute;
  expect(await client.message(answer).clip).not.toBeNull();
  expect(sent).toHaveBeenCalledTimes(3);

  // A Settings read that doesn't allow ambient sound: even a return or an ask asks nothing.
  const quiet = new MediaDeskSounds({ deskUrl: url, fetch: sent });
  quiet.useSettings({ media: NO_MEDIA, mediaPass: pass });
  expect(await quiet.message(answer, undefined, { asked: true }).clip).toBeNull();
  expect(sent).toHaveBeenCalledTimes(3);
});

it("gives a clip when one sharp sound stands over a faint bed", async () => {
  const click = tone(0.001, 1000);
  const parts = [
    { id: "bed", file: "bed", role: "bed", start: 0, name: "wind", levelDb: -40 },
    { id: "click", file: "click", role: "effect", start: 1, name: "a click" },
  ] as const;
  const files = new Map([
    ["bed", tone(5, 220)],
    ["click", click],
  ]);
  const clip = await assetgroveMixer().mix(parts, files, { signal: AbortSignal.timeout(20_000) });
  expect(clip.mediaType).toBe("audio/mpeg");
  expect(clip.transcript.map((entry) => "name" in entry && entry.name)).toContain("a click");
});
