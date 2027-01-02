// test-tier: 1
// test-seconds: 22
// test-reason: Runs the local media command and real MP3 mixer.
// test-claim: Free clips play the place and currently audible recordings with light fallback.
import { expect, it } from "vitest";
import { localMedia } from "../../runtime/local/media.js";
import { worldTurn } from "../../runtime/src/world-media.js";
import { validateAssets } from "../src/assets.js";
import { run } from "../src/jobs.js";
import { ambience, answer, files, ink } from "./fixture.mjs";
import { lateStore, wholeTurn } from "./late-turn.mjs";
import { tone } from "./radio-fixtures.js";

const wav = (hz, seconds = 10) => Buffer.from(tone(seconds, hz)).toString("base64");
const assets = {
  ...files,
  "day.wav": wav(200),
  "hut.wav": wav(300),
  "rim.wav": wav(400),
  "wind.wav": wav(500, 4),
  "hum.wav": wav(600, 2),
};
const sounds = {
  "light.daylight": "day.wav",
  "light.illuminated": "hut.wav",
  "light.dark": "rim.wav",
};
const look = { ...ink, sounds };
const radio = {
  ...ambience.look.radio,
  places: { Rim: { ambience: "wind" } },
  sounds: { "A hum": "hum" },
};
const set = { wind: "wind.wav", hum: "hum.wav" };
const at = (name) => ({
  ...answer,
  light: "daylight",
  look: { ...answer.look, name, spaceId: name.toLowerCase() },
});

async function render(view, style, kind = "clip", recordings) {
  const header = await run(
    "sound",
    { answer: view, look: style, kind, set: recordings, files: assets },
    new Uint8Array(),
  );
  expect(header.spentMicrousd).toBe(0);
  expect(header.transcript[0]).toMatchObject({ start: 0, end: 10 });
  expect(header.bytes.length).toBeGreaterThan(0);
  return Buffer.from(header.bytes);
}

it("plays distinct place recordings in the same daylight", async () => {
  const style = { ...ink, sounds: { ...sounds, "place:hut": "hut.wav", "place:rim": "rim.wav" } };
  const hut = await render(at("Hut"), style);
  const rim = await render(at("Rim"), style);
  expect(hut.equals(rim)).toBe(false);
  expect(hut.equals(await render({ ...at("Hut"), light: "lantern" }, look))).toBe(true);
  expect(rim.equals(await render({ ...at("Rim"), light: "dark" }, look))).toBe(true);
});

it("keeps the light fallback when the place recording is absent", async () => {
  const day = await render(at("Hill"), look);
  const missing = await render(at("Rim"), { ...look, radio }, "clip", {});
  expect(missing.equals(day)).toBe(true);
  expect(day.equals(await render({ ...at("Hill"), light: "lantern" }, look))).toBe(false);
});

it("shares radio ambience including the final partial loop", async () => {
  const style = { ...look, radio };
  const clip = await render(at("Rim"), style, "clip", set);
  expect(clip.equals(await render(at("Rim"), style, "ambience", set))).toBe(true);
});

it("mixes a standing sound only while heard at the same place", async () => {
  const fetch = localMedia();
  const store = lateStore();
  const factory = {
    store: () => store,
    retain: (start) => start(),
    service: { fetch: (url, init) => fetch(new Request(url, init)) },
    settings: { look: { ...look, radio }, files: assets, set, digest: "rim" },
  };
  const turn = {
    scope: { tenantId: "t", worldId: "w", timelineId: "l", spaceId: "rim" },
    holder: "Ada",
    grant: async () => ({ allowed: ["ambient_sound"], granted: ["ambient_sound"] }),
    presents: "sound",
    answer: at("Rim"),
  };
  const listen = async (heard) => {
    const asked = { ...turn, radio: { world: { heard } } };
    const { content } = await wholeTurn(factory, asked, await worldTurn(factory, asked, "sound"));
    expect(content[1]?.type).toBe("audio");
    return content;
  };
  const quiet = await listen([]);
  const heard = [{ sound: "A hum", text: "A hum from below", exit: "down", distanceM: 2 }];
  const humming = await listen(heard);
  expect(humming[0].text).toContain("A hum from below");
  expect(humming[1].data === quiet[1].data).toBe(false);
  const reference = await render({ ...turn.answer, heard }, { ...look, radio }, "ambience", set);
  expect(humming[1].data === reference.toString("base64")).toBe(true);
  expect(await listen([])).toEqual(quiet);
});

it("mixes identical sources once per exit", async () => {
  const hum = { sound: "A hum", text: "A hum from below", exit: "down" };
  const above = { ...hum, text: "A hum from above", exit: "up" };
  const style = { ...look, radio };
  const view = { ...at("Rim"), heard: [hum, hum, above] };
  const clip = await run(
    "sound",
    { answer: view, look: style, kind: "clip", set, files: assets },
    new Uint8Array(),
  );
  expect(clip.transcript.slice(1).map((line) => line.words)).toEqual([hum.text, above.text]);
  const reference = await render({ ...view, heard: [hum, above] }, style, "ambience", set);
  expect(Buffer.from(clip.bytes).equals(reference)).toBe(true);
});

it("measures only selected beds for clips and all beds for publication", async () => {
  const style = { ...ink, sounds: { ...sounds, "place:rim": "hum.wav" } };
  const hill = at("Hill");
  expect((await render(hill, style)).equals(await render(hill, look))).toBe(true);
  await expect(render(at("Rim"), style)).rejects.toThrow("must play for 10 seconds");
  await expect(validateAssets({ look: style, files: assets })).rejects.toThrow(
    "must play for 10 seconds",
  );
});
