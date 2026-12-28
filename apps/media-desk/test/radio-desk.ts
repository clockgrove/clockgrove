// The radio play's desk for its journeys: the real server, library and mixer, with Assetgrove's own
// replaceable provider giving recorded answers.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openBlobStore } from "@clockgrove/grovestore";
import type { PreparedCall } from "@clockgrove/media-factory/adapters/assetgrove.js";
import { assetgroveMaker, assetgroveMixer } from "@clockgrove/media-factory/adapters/assetgrove.js";
import { createPaintings, createWhyStrips } from "@clockgrove/media-factory/picture/index.js";
import { readLook } from "@clockgrove/media-factory/picture/look.js";
import type { Maker, Mixer, MixPart } from "@clockgrove/media-factory/ports.js";
import { createRadio } from "@clockgrove/media-factory/radio/play.js";
import { readSet, readySet, soundSource } from "@clockgrove/media-factory/radio/set.js";
import { WaveFile } from "wavefile";
import { createDesk } from "../src/desk.js";
import { groveShelf } from "../src/keep.js";
import { MIN_CHECK_MICROUSD } from "../src/main.js";
import { createDeskServer } from "../src/server.js";
import { createTicketBook } from "../src/tickets.js";
import { MediaDeskRadio } from "./media-radio.js";
import { OWNER_TOKEN, recordedDeps } from "./recorded.js";

const ink = fileURLToPath(new URL("fixtures/pictures/ink/picture", import.meta.url));
export const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export function tone(seconds: number, hertz: number): Uint8Array {
  const samples = Float32Array.from(
    { length: Math.round(seconds * 24_000) },
    (_, i) => Math.sin((2 * Math.PI * hertz * i) / 24_000) * (0.5 + 0.4 * Math.sin(i / 900)),
  );
  const file = new WaveFile();
  file.fromScratch(1, 24_000, "32f", samples);
  return file.toBuffer();
}
export const RADIO = {
  narrator: "luna",
  voices: { Mara: "apollo" },
  inhabitant: "orion",
  visitor: "thalia",
  places: { "Cave mouth": { ambience: "wind", floor: "stone" }, "Dry hall": { floor: "wood" } },
  things: { cup: "glass", bone: "bone" },
  sounds: { "A low hum": "hum" },
};
export async function lookWith(radio: unknown) {
  const dir = await mkdtemp(join(tmpdir(), "radio-"));
  await cp(ink, dir, { recursive: true });
  const look = JSON.parse(await readFile(join(dir, "look.json"), "utf8"));
  await writeFile(join(dir, "look.json"), JSON.stringify({ ...look, radio }));
  return readLook(dir);
}
export const HUM = { sound: "A low hum", text: "A low hum comes from the west.", exit: "west" };
export function answer(turn: number, place: string, extra: Record<string, unknown> = {}) {
  return {
    gameId: "cave",
    guestId: "g1",
    turn,
    score: 0,
    outcome: "playing",
    look: { ok: true, name: place, description: `${place}: wet stone.`, exits: [], entities: [] },
    light: "lantern",
    inventory: [],
    people: [],
    ...extra,
  };
}
export const MARA = {
  speaker: { id: "mara", name: "Mara", kind: "inhabitant" },
  text: "Mind the drop.",
};

const closing: (() => Promise<void>)[] = [];
/** Each file that makes a radio desk closes them after every test. */
export async function closeRadioDesks() {
  for (const close of closing.splice(0)) await close();
}

/**
 * A desk speaking through the library on recorded answers; `heard` says how each line comes back.
 * With `liveKey` the library calls the real gateway instead.
 */
export async function radioDesk(
  options: {
    budget?: number;
    checkMicrousd?: number;
    heard?: Record<string, { clear: boolean; transcript: string }>;
    set?: string;
    kept?: string;
    radio?: unknown;
    artReadings?: string[];
    providerReady?: Promise<void>;
    worldKey?: Parameters<typeof createTicketBook>[0]["worldKey"];
    liveKey?: string;
    speechMicrousd?: number;
  } = {},
) {
  const calls: PreparedCall[] = [];
  const art =
    options.artReadings &&
    JSON.parse(await readFile(new URL("fixtures/painting/answers.json", import.meta.url), "utf8"));
  // The recogniser is never given the script: the line being checked is known here alone.
  const checking = new AsyncLocalStorage<string>();
  const recorded = async (call: PreparedCall) => {
    await options.providerReady;
    calls.push(call);
    if (options.artReadings) {
      if (call.operation === "vision")
        return { requestId: "read", costUsd: 0.002, text: options.artReadings.shift() ?? "null" };
      return {
        requestId: "paint",
        costUsd: 0.04,
        media: { mediaType: "image/png", bytes: Buffer.from(art.painting.media.base64, "base64") },
      };
    }
    if (call.kind === "transcribe") {
      const line = checking.getStore() as string;
      const text = JSON.stringify(options.heard?.[line] ?? { clear: true, transcript: line });
      return { requestId: `r${calls.length}`, costUsd: 0.0002, text };
    }
    const seconds = call.kind === "speech" ? 0.6 + call.prompt.length / 40 : 1.5;
    const media = { mediaType: "audio/wav", bytes: tone(seconds, 300 + calls.length * 50) };
    return { requestId: `r${calls.length}`, costUsd: 0.001, media };
  };
  const library = assetgroveMaker({
    painter: { model: "openai/gpt-image-2.6-sunburst", maxCostMicrousd: 60_000 },
    sound: { model: "elevenlabs/eleven-text-to-sound-v3", maxCostMicrousd: 20_000 },
    reader: { maxCostMicrousd: 5_000 },
    speech: { maxCostMicrousd: options.speechMicrousd ?? 5_000 },
    check: { maxCostMicrousd: options.checkMicrousd ?? MIN_CHECK_MICROUSD },
    ...(options.liveKey === undefined ? { provider: recorded } : { apiKey: options.liveKey }),
  });
  const maker: Maker = {
    ...library,
    checkLine: (line, o) => checking.run(line.words, () => library.checkLine(line, o)),
  };
  const set = await recordedDeps("clear", {
    maker,
    sweepEveryMs: 0,
    ...(options.budget === undefined ? {} : { budgetMicrousd: options.budget }),
  });
  const desk = await createDesk(
    options.worldKey
      ? {
          ...set.deps,
          tickets: createTicketBook({ worldKey: options.worldKey, deskKey: set.deskKey }),
        }
      : set.deps,
  );
  const kept = options.kept ?? (await mkdtemp(join(tmpdir(), "radio-kept-")));
  const store = await openBlobStore(`file://${kept}`);
  const real = assetgroveMixer();
  const mixes: { parts: readonly MixPart[]; files: string[] }[] = [];
  const mixer: Mixer = {
    ...real,
    mix(parts, files, o) {
      mixes.push({ parts, files: parts.map(({ file }) => sha(files.get(file) as Uint8Array)) });
      return real.mix(parts, files, o);
    },
  };
  const look = await lookWith(options.radio ?? RADIO);
  const sounds = options.set === undefined ? readySet() : await readSet(options.set);
  const radio = createRadio({
    desk,
    look: { ...look!, radio: look!.radio! },
    mixer,
    sounds: soundSource(sounds, desk, groveShelf(store, "sounds")),
    shelf: groveShelf(store, "radio"),
  });
  const server = createDeskServer(desk, {
    ownerToken: OWNER_TOKEN,
    radio,
    ...(options.artReadings && {
      paintings: createPaintings({ desk, look, shelf: groveShelf(store, "paintings") }),
      whyStrips: createWhyStrips({ desk, look, shelf: groveShelf(store, "strips") }),
    }),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closing.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await desk.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (
    path: string,
    body: unknown,
    media = path === "/radio" ? "voice" : "ambient_sound",
  ) => {
    const response = await fetch(`${url}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${await set.worldPass(media)}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  };
  const allowed = { allowed: true } as const;
  // As a deployed desk, it answers only under a path of the world's host.
  const asked: string[] = [];
  const client = new MediaDeskRadio({
    deskUrl: "https://world.test/media-desk",
    fetch: async (input, init) => {
      asked.push(String(input));
      const path = /^https:\/\/world\.test\/media-desk(\/.+)$/.exec(String(input))?.[1];
      return path === undefined ? new Response(null, { status: 404 }) : fetch(url + path, init);
    },
  });
  const media = {
    picture: allowed,
    ambient_sound: allowed,
    voice: allowed,
    comic_strip: allowed,
    gazette: allowed,
    video: allowed,
  };
  client.useSettings({ media, mediaPass: await set.worldPass("voice ambient_sound") });
  return { calls, mixes, post, client, kept, asked, url, desk, recorded: set };
}
