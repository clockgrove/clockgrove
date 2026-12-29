// test-tier: 1 (30s)
// test-reason: Starts a server
// test-seconds: 10
// test-claim: The listener's words place the same hum in the encoded clip and its transcript.
import { assetgroveMixer } from "@clockgrove/media-factory/adapters/assetgrove.js";
import { afterEach, expect, it } from "vitest";
import wavefile from "wavefile";
import { answer, closeRadioDesks, radioDesk, sha } from "./radio-desk.js";

afterEach(closeRadioDesks);
const sound = "A low hum";
const hum = (exit?: string, phrase = "") => ({ sound, text: sound + phrase, exit });
const turn = (...heard: ReturnType<typeof hum>[]) => ({ answer: answer(1, "Hall", { heard }) });

it("leaves east, west and local audio unchanged", async () => {
  const { post } = await radioDesk();
  const { body } = await post("/ambience", turn(hum("east"), hum("west"), hum()));
  expect(sha(Buffer.from(body.audio, "base64"))).toBe(
    "01ca5ad359f3d690e5af948f7d9d2446e8c3a5248785bc75e33cc6a484ed0dcc",
  );
});

it("keeps an unnamed bearing neutral", async () => {
  const { post, mixes } = await radioDesk();
  await post("/ambience", turn(hum("northgate", " from the passage."), hum("hall", "s"), hum()));
  expect(mixes[0]!.parts.map((p) => [p.direction, p.pan ?? 0])).toEqual(
    mixes[0]!.parts.map(() => [undefined, 0]),
  );
});

it("places every compass point and vertical with its transcript", async () => {
  const { post, mixes } = await radioDesk();
  const bearings = [
    ["north", "front", 0],
    ["ne", "front", 0.5],
    ["east", undefined, 1],
    ["southeast", "back", 0.5],
    ["south", "back", 0],
    ["sw", "back", -0.5],
    ["west", undefined, -1],
    ["northwest", "front", -0.5],
    ["up", "above", 0],
    ["down", "below", 0],
  ] as const;
  const { body } = await post("/radio", turn(...bearings.map(([exit]) => hum(exit, " echoes."))));
  expect(body.sent).toBe(true);
  const names = [
    "north",
    "northeast",
    "east",
    "southeast",
    "south",
    "southwest",
    "west",
    "northwest",
    "up",
    "down",
  ].map((d) => `A low hum echoes. (${d})`);
  expect(
    body.transcript
      .filter((line: { name?: string }) => line.name?.startsWith(sound))
      .map((line: { name: string }) => line.name),
  ).toEqual(names);
  const beds = mixes[0]!.parts.filter((p) => p.role === "bed");
  for (const [i, [, direction, pan]] of bearings.entries()) {
    const pieces = beds.filter((p) => "name" in p && p.name === names[i]);
    expect(pieces.length).toBeGreaterThan(0);
    for (const part of pieces)
      expect([part.direction, part.pan, part.distanceM]).toEqual([direction, pan, 2]);
  }
});

// Decode the first hum before the loop point. Compare its envelope in 20 ms windows
// (several tone cycles, short enough to resolve the mixer's fastest pulse).
async function envelope(audio: string) {
  const bytes = await assetgroveMixer().cut(Buffer.from(audio, "base64"), 1.4, {
    signal: new AbortController().signal,
  });
  const wav = new wavefile.WaveFile(bytes);
  const channels = wav.getSamples(false, Float64Array) as unknown as Float64Array[] | Float64Array;
  const samples = Array.isArray(channels) ? channels[0]! : channels;
  const levels = Array.from({ length: 70 }, (_, i) =>
    Math.sqrt(samples.subarray(i * 480, (i + 1) * 480).reduce((sum, x) => sum + x * x, 0) / 480),
  );
  const mean = levels.reduce((sum, x) => sum + x, 0) / levels.length;
  return { mean, shape: levels.map((x) => x / mean) };
}

it("renders audible cues from the listener's phrases even through opaque exits", async () => {
  const { post, mixes } = await radioDesk();
  const clips = [];
  for (const [exit, phrase, direction] of [
    [undefined, "", undefined],
    ["mouth", " from the north.", "front"],
    ["path", " from the south.", "back"],
    ["roof", " from above.", "above"],
    ["seep", " from below.", "below"],
  ] as const) {
    const { body } = await post("/ambience", turn(hum(exit, phrase)));
    expect(body.transcript).toContainEqual(expect.objectContaining({ name: sound + phrase }));
    for (const part of mixes.at(-1)!.parts)
      expect([part.direction, part.pan ?? 0]).toEqual([direction, 0]);
    const clip = await envelope(body.audio);
    if (direction === "front") expect(clip.mean / clips[0]!.mean).toBeCloseTo(0.5, 1);
    else
      for (const other of clips) {
        // Decision: require at least 8% RMS variation after removing gain, well above codec noise.
        const delta = clip.shape.reduce((sum, x, i) => sum + (x - other.shape[i]!) ** 2, 0);
        expect(Math.sqrt(delta / clip.shape.length)).toBeGreaterThan(0.08);
      }
    clips.push(clip);
  }
});
