import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import exifr from "exifr";
import {
  ALL_FORMATS,
  BufferSource,
  BufferTarget,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  Input,
  Mp4OutputFormat,
  Output,
} from "mediabunny";
import { parseBuffer } from "music-metadata";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { blurBoxes, CleanError, cleanPhoto, cleanSound, sniffType } from "../src/clean.js";

const fixture = (name: string) =>
  new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
const decodeHeic = createRequire(import.meta.url)("heic-decode") as (input: {
  buffer: Uint8Array;
}) => Promise<{ width: number; height: number; data: Uint8ClampedArray }>;
/** The real iPhone photo's own pixels at 400 x 300, decoded independently of the code under test. */
async function smallPhoto(): Promise<Buffer> {
  const { width, height, data } = await decodeHeic({ buffer: fixture("heic-iphone7.heic") });
  return sharp(Buffer.from(data), { raw: { width, height, channels: 4 } })
    .resize(400, 300)
    .png()
    .toBuffer();
}
const text = (bytes: Uint8Array) => Buffer.from(bytes).toString("latin1");
/**
 * The recording with an edit list put in its one track: each edit is [segment duration in the
 * movie's clock, media time in the track's clock, rate as 16.16, 1 by default]. The sample's
 * `moov` follows its `mdat`, so no chunk offset moves.
 */
function withEdits(m4a: Uint8Array, edits: readonly (readonly number[])[]): Uint8Array {
  const view = new DataView(m4a.buffer, m4a.byteOffset, m4a.byteLength);
  const name = (at: number) => text(m4a.subarray(at + 4, at + 8));
  // A size of 1 means a 64-bit size follows, as the sample's `mdat` has.
  const size = (at: number) =>
    view.getUint32(at) === 1 ? Number(view.getBigUint64(at + 8)) : view.getUint32(at);
  const find = (start: number, end: number, wanted: string) => {
    for (let at = start; at < end; at += size(at)) if (name(at) === wanted) return at;
    throw new Error(`no ${wanted}`);
  };
  const moov = find(0, m4a.length, "moov");
  const trak = find(moov + 8, moov + view.getUint32(moov), "trak");
  const tkhd = find(trak + 8, trak + view.getUint32(trak), "tkhd");
  const insertAt = tkhd + view.getUint32(tkhd);
  const elstSize = 16 + 12 * edits.length;
  const edts = new Uint8Array(8 + elstSize);
  const out = new DataView(edts.buffer);
  out.setUint32(0, edts.length);
  edts.set(new TextEncoder().encode("edts"), 4);
  out.setUint32(8, elstSize);
  edts.set(new TextEncoder().encode("elst"), 12);
  out.setUint32(20, edits.length);
  edits.forEach(([segment = 0, mediaTime = 0, rate = 0x10000], index) => {
    out.setUint32(24 + index * 12, segment);
    out.setInt32(28 + index * 12, mediaTime);
    out.setInt32(32 + index * 12, rate);
  });
  const result = new Uint8Array(m4a.length + edts.length);
  result.set(m4a.subarray(0, insertAt));
  result.set(edts, insertAt);
  result.set(m4a.subarray(insertAt), insertAt + edts.length);
  const grown = new DataView(result.buffer);
  for (const box of [moov, trak]) grown.setUint32(box, view.getUint32(box) + edts.length);
  return result;
}
const pixel = async (jpeg: Uint8Array, x: number, y: number) => [
  ...(await sharp(jpeg).extract({ left: x, top: y, width: 1, height: 1 }).raw().toBuffer()),
];

describe("the desk keeps a fresh copy made from the picture or sound itself", () => {
  it("strips location, device, time, thumbnail and edit history from a real iPhone HEIC and turns Display P3 into sRGB", async () => {
    const heic = fixture("heic-iphone7.heic");
    const before = await exifr.parse(heic, true);
    expect(before.GPSLatitude).toEqual([38, 2, 47.91]);
    expect(before.Make).toBe("Apple");
    expect(before.ProfileDescription).toBe("Display P3");
    expect(sniffType(heic)).toBe("heic");

    const out = await cleanPhoto(heic);
    expect([out.width, out.height]).toEqual([4032, 3024]);
    expect(sniffType(out.jpeg)).toBe("jpeg");
    const after = (await exifr.parse(out.jpeg, true)) ?? {};
    for (const tag of "GPSLatitude Make Model Software DateTime DateTimeOriginal ProfileDescription".split(
      " ",
    )) {
      expect(after[tag]).toBeUndefined();
    }
    expect(await exifr.thumbnail(out.jpeg)).toBeUndefined();
    const meta = await sharp(out.jpeg).metadata();
    expect([meta.width, meta.height, meta.space, meta.hasProfile, meta.exif, meta.xmp]).toEqual([
      4032,
      3024,
      "srgb",
      false,
      undefined,
      undefined,
    ]);
    for (const trace of ["Apple", "iPhone", "heic-iphone7", "Exif", "http://ns.adobe.com/xap"]) {
      expect(text(out.jpeg)).not.toContain(trace);
    }
  });

  it("converts a colour from its embedded profile rather than reading its numbers as sRGB", async () => {
    const srgbGreen = Buffer.from([0, 255, 0]);
    const p3Tagged = await sharp(srgbGreen, { raw: { width: 1, height: 1, channels: 3 } })
      .png()
      .withIccProfile("p3")
      .toBuffer();
    expect([...(await sharp(p3Tagged, { ignoreIcc: true }).raw().toBuffer())]).toEqual([
      117, 251, 76,
    ]);
    expect((await exifr.parse(p3Tagged, { icc: true })).ProfileDescription).toBe("sP3C");

    const out = await cleanPhoto(p3Tagged);
    const [r, g, b] = await pixel(out.jpeg, 0, 0);
    expect(r).toBeLessThanOrEqual(8);
    expect(g).toBe(255);
    expect(b).toBeLessThanOrEqual(8);
  });

  it("turns an iPhone-style JPEG with EXIF orientation 6 upright and drops its EXIF", async () => {
    const marker = {
      create: { width: 40, height: 40, channels: 4, background: "#ff0000" },
    } as const;
    const rotated = await sharp(await smallPhoto())
      .composite([{ input: marker, left: 0, top: 0 }])
      .withExif({ IFD0: { Make: "Apple", Model: "iPhone 7" } })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    const before = await exifr.parse(rotated, true);
    expect([before.Orientation, before.Make]).toEqual(["Rotate 90 CW", "Apple"]);

    const out = await cleanPhoto(rotated);
    expect([out.width, out.height]).toEqual([300, 400]);
    expect(await exifr.parse(out.jpeg, true)).toBeUndefined();
    // Stored top-left shows at the top-right once turned 90 degrees clockwise.
    const [r, g, b] = await pixel(out.jpeg, 300 - 20, 20);
    expect(r).toBeGreaterThan(240);
    expect(Math.max(g ?? 255, b ?? 255)).toBeLessThan(16);
  });

  it("blurs only inside the boxes", async () => {
    const small = await sharp(await smallPhoto())
      .jpeg({ quality: 85 })
      .toBuffer();
    const blurred = await blurBoxes(small, [{ left: 0.25, top: 0.25, width: 0.25, height: 0.25 }]);
    const region = { left: 100, top: 75, width: 100, height: 75 };
    const inBefore = await sharp(small).extract(region).raw().toBuffer();
    const inAfter = await sharp(blurred).extract(region).raw().toBuffer();
    let changed = 0;
    for (let i = 0; i < inBefore.length; i++)
      changed += Math.abs((inBefore[i] ?? 0) - (inAfter[i] ?? 0));
    expect(changed / inBefore.length).toBeGreaterThan(5);
    const far = await pixel(blurred, 350, 260);
    const farBefore = await pixel(small, 350, 260);
    far.forEach((value, i) => {
      expect(Math.abs(value - (farBefore[i] ?? 0))).toBeLessThanOrEqual(3);
    });
    expect(await exifr.parse(blurred, true)).toBeUndefined();
  });

  it("repackages a real Voice Memos recording with no title, device, memo id or 2021 date", async () => {
    const m4a = fixture("voice-memo.m4a");
    const uuid = "69486AEA-BFF7-4C37-986B-12C97DF847B6";
    const before = await parseBuffer(m4a);
    expect(before.common.title).toBe("Test sample");
    expect(before.common.encodedBy).toBe("com.apple.VoiceMemos (iPhone van Maarten (null))");
    expect(before.format.creationTime?.getUTCFullYear()).toBe(2021);
    expect(text(m4a)).toContain(uuid);
    expect(sniffType(m4a)).toBe("m4a");

    const out = await cleanSound(m4a);
    const after = await parseBuffer(out.m4a);
    const { title, encodedBy, date, year, tool } = after.common as typeof after.common & {
      tool?: string;
    };
    expect([title, encodedBy, date, year, tool]).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(after.native).toEqual({});
    expect(after.format.creationTime?.toISOString()).toBe("1904-01-01T00:00:00.000Z");
    expect([after.format.codec, after.format.sampleRate, after.format.numberOfChannels]).toEqual([
      "MPEG-4/AAC",
      48000,
      1,
    ]);
    expect(
      Math.abs((after.format.duration ?? 0) - (before.format.duration ?? 0)),
    ).toBeLessThanOrEqual(0.05);
    expect(Math.abs(out.durationS - 1.024)).toBeLessThanOrEqual(0.05);
    for (const trace of ["iPhone", "VoiceMemos", "Test sample", uuid, "voice-memo"]) {
      expect(text(out.m4a)).not.toContain(trace);
    }
  });

  it("drops a track name that carries a device and file name", async () => {
    const name = "iPhone van Maarten voice-memo.m4a";
    const input = new Input({
      source: new BufferSource(fixture("voice-memo.m4a")),
      formats: ALL_FORMATS,
    });
    const [track] = await input.getAudioTracks();
    if (track === undefined) throw new Error("the sample has an audio track");
    const target = new BufferTarget();
    const output = new Output({ format: new Mp4OutputFormat(), target });
    const source = new EncodedAudioPacketSource("aac");
    output.addAudioTrack(source, { name, languageCode: "nld" });
    await output.start();
    let first = true;
    for await (const packet of new EncodedPacketSink(track).packets()) {
      await source.add(
        packet,
        first ? { decoderConfig: (await track.getDecoderConfig()) ?? undefined } : undefined,
      );
      first = false;
    }
    source.close();
    await output.finalize();
    const named = new Uint8Array(target.buffer ?? new ArrayBuffer(0));
    expect(text(named)).toContain(name);

    const out = await cleanSound(named);
    expect(text(out.m4a)).not.toContain("iPhone");
    expect(text(out.m4a)).not.toContain("voice-memo");
    const [cleaned] = await new Input({
      source: new BufferSource(out.m4a),
      formats: ALL_FORMATS,
    }).getAudioTracks();
    expect([await cleaned?.getName(), await cleaned?.getLanguageCode()]).toEqual([null, "und"]);
  });

  it("copies only the sound a recording's edit list plays, and refuses edits it can't apply", async () => {
    const m4a = fixture("voice-memo.m4a");
    const packets = async (bytes: Uint8Array) => {
      const [track] = await new Input({
        source: new BufferSource(bytes),
        formats: ALL_FORMATS,
      }).getAudioTracks();
      if (track === undefined) throw new Error("no audio track");
      const all = [];
      for await (const packet of new EncodedPacketSink(track).packets()) all.push(packet);
      return all;
    };
    expect(await packets(m4a)).toHaveLength(48);
    expect(await packets((await cleanSound(m4a)).m4a)).toHaveLength(48);
    // Both clocks run at 48,000 a second; a packet is 1,024 samples.
    const startTrim = withEdits(m4a, [[24_000, 24_000]]);
    const trimmed = await packets(startTrim);
    expect(trimmed).toHaveLength(48);
    const kept = await packets((await cleanSound(startTrim)).m4a);
    // Packets 0 to 22 end before 0.5 s, the trimmed speech, and are gone; 23 to 46 play.
    expect(kept).toHaveLength(24);
    const original = await packets(m4a);
    expect(Buffer.from(kept[0]?.data ?? []).equals(Buffer.from(original[23]?.data ?? []))).toBe(
      true,
    );
    const endTrim = await packets((await cleanSound(withEdits(m4a, [[12_000, 0]]))).m4a);
    expect(endTrim).toHaveLength(12);
    await expect(
      cleanSound(
        withEdits(m4a, [
          [12_000, 0],
          [12_000, 24_000],
        ]),
      ),
    ).rejects.toBeInstanceOf(CleanError);
    await expect(cleanSound(withEdits(m4a, [[12_000, 0, 0x20000]]))).rejects.toBeInstanceOf(
      CleanError,
    );
  });

  it("refuses a recording with more than one audio track, as it can't know which was meant", async () => {
    const input = new Input({
      source: new BufferSource(fixture("voice-memo.m4a")),
      formats: ALL_FORMATS,
    });
    const [track] = await input.getAudioTracks();
    if (track === undefined) throw new Error("the sample has an audio track");
    const decoderConfig = (await track.getDecoderConfig()) ?? undefined;
    const target = new BufferTarget();
    const output = new Output({ format: new Mp4OutputFormat(), target });
    const sources = [new EncodedAudioPacketSource("aac"), new EncodedAudioPacketSource("aac")];
    for (const source of sources) output.addAudioTrack(source);
    await output.start();
    let first = true;
    for await (const packet of new EncodedPacketSink(track).packets()) {
      for (const source of sources) await source.add(packet, first ? { decoderConfig } : undefined);
      first = false;
    }
    for (const source of sources) source.close();
    await output.finalize();
    const twoTracks = new Uint8Array(target.buffer ?? new ArrayBuffer(0));
    await expect(cleanSound(twoTracks)).rejects.toBeInstanceOf(CleanError);
  });

  it("refuses input it cannot decode", async () => {
    const junk = new TextEncoder().encode("not a picture or a sound at all");
    expect(sniffType(junk)).toBeUndefined();
    await expect(cleanPhoto(junk)).rejects.toBeInstanceOf(CleanError);
    await expect(cleanSound(junk)).rejects.toBeInstanceOf(CleanError);
    const truncated = fixture("heic-iphone7.heic").subarray(0, 4000);
    await expect(cleanPhoto(truncated)).rejects.toBeInstanceOf(CleanError);
  });
});
