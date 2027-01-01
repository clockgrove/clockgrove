// test-tier: 1
// test-seconds: 16
// test-claim: The media command discloses only AI artwork used in each file and header.
// test-reason: Run the executable with real image codecs for each layout and output format.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { expect, test } from "vitest";
import { command, file, files, ink } from "./fixture.mjs";

const { ada, bo } = JSON.parse(file("pictures/answers.json"));
const prefix = "http://cv.iptc.org/newscodes/digitalsourcetype/";
const composite = "compositeWithTrainedAlgorithmicMedia";
const privateText = "private prompt trainedAlgorithmicMedia";

async function style(key, code) {
  const xmp = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:iptc="http://iptc.org/std/Iptc4xmpExt/2008-02-29/" xmlns:p="urn:provider" p:prompt="${privateText}"><iptc:DigitalSourceType>${prefix}${code}</iptc:DigitalSourceType></rdf:Description></rdf:RDF></x:xmpmeta>`;
  const bytes = await sharp(Buffer.from(files[ink.pieces[key]], "base64"))
    .png()
    .withExif({ IFD0: { Artist: "private artist" } })
    .withXmp(xmp)
    .toBuffer();
  return {
    look: { ...ink, pieces: { ...ink.pieces, [key]: "piece.png" } },
    files: { ...files, "piece.png": bytes.toString("base64") },
  };
}

function invoke(body, job = "draw") {
  const output = execFileSync(command, [job], {
    input: JSON.stringify(body) + "\n",
    env: { PATH: process.env.PATH, AI_GATEWAY_API_KEY: randomUUID() },
  });
  const end = output.indexOf(10);
  const header = JSON.parse(output.subarray(0, end));
  expect(header.error).toBeUndefined();
  let offset = end + 1;
  const frames = (header.panels ?? [header]).map((meta) => {
    const bytes = output.subarray(offset, offset + meta.length);
    offset += meta.length;
    return { meta, bytes };
  });
  expect(offset).toBe(output.length);
  return frames;
}

async function verify({ meta, bytes }, marked, format = "png") {
  const info = await sharp(bytes).metadata();
  expect(info.format).toBe(format);
  expect(info.exif).toBeUndefined();
  expect(bytes.includes(privateText)).toBe(false);
  expect(bytes.includes("private artist")).toBe(false);
  if (marked) {
    expect(info.xmp?.toString()).toContain(
      `<Iptc4xmpExt:DigitalSourceType>${prefix}${composite}</Iptc4xmpExt:DigitalSourceType>`,
    );
    expect(info.xmp.toString()).toContain(
      'xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/"',
    );
    expect(meta).toMatchObject({ madeBy: "ai", digitalSourceType: composite });
  } else {
    expect(info.xmp).toBeUndefined();
    expect(meta.madeBy).toBeUndefined();
    expect(meta.digitalSourceType).toBeUndefined();
  }
}

test("plain drawings omit the mark even with unrelated metadata or unused AI art", async () => {
  for (const options of [
    {},
    { look: ink, files },
    await style("thing", "digitalCreation"),
    await style("place.dark", "trainedAlgorithmicMedia"),
  ]) {
    await verify(invoke({ answer: ada[0], ...options })[0], false);
  }
});

test("composite drawings disclose used pieces per format, layout and fallback panel", async () => {
  const art = await style("thing", "trainedAlgorithmicMedia");
  for (const format of ["png", "jpeg", "webp"]) {
    await verify(invoke({ ...art, answer: ada[0], format })[0], true, format);
  }
  const token = `<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8">
    <metadata><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
      <rdf:Description xmlns:art="http://iptc.org/std/Iptc4xmpExt/2008-02-29/" art:DigitalSourceType="${prefix}${composite}"/>
    </rdf:RDF></metadata><rect width="8" height="8"/></svg>`;
  const bandFiles = { ...files, [ink.pieces.thing]: Buffer.from(token).toString("base64") };
  await verify(invoke({ look: ink, files: bandFiles, answer: bo[1], layout: "band" })[0], true);
  const notebook = {
    version: 1,
    entries: [
      {
        kind: "perceived",
        heard: true,
        eventId: "b",
        at: "2",
        about: [{ kind: "thing", id: "hammer", name: "Hammer" }],
        text: "Steps.",
      },
    ],
  };
  await verify(invoke({ ...art, notebook })[0], true);
  const fallback = {
    ...art,
    limitMicrousd: 0,
    making: {
      painter: { model: "openai/gpt-image-2.6-sunburst", maxMicrousd: 300000 },
      reader: { maxMicrousd: 30000 },
      sound: { model: "elevenlabs/eleven-text-to-sound-v3", maxMicrousd: 20000 },
    },
  };
  const panels = [
    ada[0],
    { ...ada[0], turn: ada[0].turn + 1, look: { ...ada[0].look, name: "Unmapped" } },
  ];
  for (const frames of [invoke({ ...art, panels }), invoke({ ...fallback, panels }, "paint")]) {
    await verify(frames[0], true);
    await verify(frames[1], false);
  }
  const chain = {
    world: "w",
    visitor: "v",
    moments: Array.from({ length: 3 }, () => ({ caption: "A tap.", thing: "Hammer" })),
  };
  await verify(invoke({ ...fallback, chain }, "paint")[0], true);
});
