import { budget } from "./budget.js";
import type { Report } from "./diagnostics.js";
import { type MakingJobs, makingJobs } from "./making.js";
import type { DrawnFrame } from "./picture/draw.js";
import { BED_SOUNDS, type Look, parseLook } from "./picture/look.js";
import type { Shown } from "./picture/painting.js";
import { CLIP_SECONDS, createSounds, type MixCache, type Sounds } from "./picture/sounds.js";
import type { MadeMedia, Maker, PaintingShelf } from "./ports.js";
import { ConfigError, readMaking, required } from "./settings.js";

export type Header = Record<string, unknown>;
type Answer = Header & { bytes?: Uint8Array };
const holder = { world: "factory", holder: "caller" };
const shelf: PaintingShelf = {
  async read() {
    return undefined;
  },
  async put() {},
};
async function makers(body: Header, account: ReturnType<typeof budget>): Promise<MakingJobs> {
  let maker: Maker | undefined;
  if (body.making !== undefined) {
    const config = readMaking(JSON.stringify(body.making), "making");
    const { assetgroveMaker } = await import("./adapters/assetgrove.js");
    maker = assetgroveMaker({
      ...config,
      bill: account.bill,
      failure: account.failure,
      apiKey: required("AI_GATEWAY_API_KEY"),
    });
  }
  return {
    ...makingJobs(
      maker,
      account.paid,
      () => false,
      () => false,
      new Set(),
      body.retryReading !== false,
    ),
    makers: () => maker,
    countPainting() {},
  };
}

type Frame = DrawnFrame | Shown;
async function render(frames: readonly Frame[], format: unknown): Promise<Answer> {
  if (format !== undefined && format !== "png" && format !== "jpeg" && format !== "webp")
    throw new ConfigError("format");
  const { renderDrawing } = await import("./picture/disclosure.js");
  const encode = renderDrawing(format ?? "png");
  const parts = await Promise.all(
    frames.map(async (frame) => {
      const { bytes, disclosure } =
        "image" in frame
          ? { bytes: Buffer.from(frame.image, "base64"), disclosure: undefined }
          : await encode(frame);
      const type = "image" in frame ? frame.type : "image/" + (format ?? "png");
      const extra =
        "painted" in frame
          ? frame.painted
            ? { painted: true, madeBy: frame.madeBy }
            : { painted: false, why: frame.why }
          : {};
      return {
        bytes,
        meta: { alt: frame.alt, type, length: bytes.length, ...extra, ...disclosure },
      };
    }),
  );
  if (parts.length === 1) return { ...parts[0]!.meta, bytes: parts[0]!.bytes };
  return { panels: parts.map((p) => p.meta), bytes: Buffer.concat(parts.map((p) => p.bytes)) };
}

async function picture(
  body: Header,
  look: Look | undefined,
  factory?: MakingJobs,
  ready?: () => void,
): Promise<Answer> {
  // Sound commands share this entry point and have a short foreground deadline.
  const { altText, createPaintings, createPictures, draw } = await import("./picture/index.js");
  const drawings = await import("./picture/draw.js");
  if (!factory) {
    // The local work deadline starts at READY. Load the drawing modules on cold-start time.
    const [boardModule, bandModule] = await Promise.all([
      body.notebook === undefined ? undefined : import("./picture/board.js"),
      body.layout === "band" ? import("./picture/band.js") : undefined,
      import("./picture/disclosure.js"),
    ]);
    ready?.();
    if (bandModule) {
      const band = bandModule.drawBand(body.answer, body.before, body.seen, look);
      return typeof band === "string" ? { error: band } : render([band], "png");
    }
    if (boardModule) {
      const { notebookBoard } = boardModule;
      const board = notebookBoard({ notebook: body.notebook, revealed: body.revealed }, look);
      return board ? render([board], body.format) : { error: "invalid" };
    }
    if (body.panels !== undefined) {
      const { stripMoments } = await import("./picture/painting.js");
      const moments = stripMoments({ panels: body.panels, before: body.before }, look?.facts);
      if (typeof moments === "string") return { error: moments };
      return render(
        moments.map(({ view }) => ({
          ...drawings.drawing((used) => draw(view, look, false, used)),
          alt: altText(view),
        })),
        body.format,
      );
    }
    const result = createPictures(look, body.living === true).picture(
      body.answer,
      body.before,
      body.seen,
    );
    return typeof result === "string" ? { error: result } : render([result], body.format);
  }
  const reader = factory.makers()?.reader;
  const qualification = { model: reader && body.qualifiedReader === reader ? reader : undefined };

  const signal = new AbortController().signal;
  if (body.chain !== undefined) {
    const { createWhyStrips, drawStrip } = await import("./picture/why-strip.js");
    const result = await createWhyStrips({ factory, look, shelf, qualification }).strip(
      holder,
      body.chain,
      signal,
    );
    if (typeof result === "string") return { error: result };
    const meta = { reader, qualifiedReader: qualification.model ?? null };
    if (result.painted) {
      const { image, ...header } = result;
      return { ...header, ...meta, bytes: Buffer.from(image, "base64") };
    }
    try {
      const fallback = drawStrip(body.chain, look);
      if (fallback) return { ...result, ...meta, ...(await render([fallback], body.format)) };
    } catch {
      // Words no picture can letter still get the refusal and its bill.
    }
    return { ...result, ...meta };
  }
  const paintings = createPaintings({
    factory,
    look,
    shelf,
    qualification,
    captionChanges: body.living === true,
  });
  const result =
    body.panels === undefined
      ? await paintings.paint(
          holder,
          {
            answer: body.answer,
            closeUp: body.closeUp,
            before: body.before,
            seen: body.seen,
            asked: body.asked ?? "look",
          },
          signal,
        )
      : await paintings.strip(holder, { panels: body.panels, before: body.before }, signal);
  if (typeof result === "string") return { error: result };
  return {
    ...(await render(
      "panels" in result
        ? result.panels
        : body.living === true &&
            !result.painted &&
            result.why !== "budget" &&
            result.why !== "dark"
          ? [{ svg: result.svg, alt: result.alt, [drawings.embedded]: result[drawings.embedded] }]
          : [result],
      body.format,
    )),
    ...(!("panels" in result) &&
      !result.painted &&
      body.living === true && { checkFailure: result.why }),
    reader,
    qualifiedReader: qualification.model ?? null,
  };
}

async function sound(
  body: Header,
  look: Look | undefined,
  account: ReturnType<typeof budget>,
  read: (name: string) => Promise<Uint8Array>,
  ready?: () => void,
  installed?: Installation,
): Promise<Answer> {
  const signal = new AbortController().signal;
  const { localMixer, prepareClipSound } = await import("./adapters/assetgrove.js");
  const mixer = localMixer(!!installed);
  ready?.();
  if (body.kind === "clip") {
    const kind = body.door === true ? "door" : "ordinary";
    let sounds = installed?.[kind];
    if (!sounds) {
      let source = installed?.prepared ?? look?.sounds;
      if (!source?.size && body.preview === true) {
        const { previewWind } = await import("./radio/set.js");
        const bytes = previewWind(CLIP_SECONDS);
        source = new Map(BED_SOUNDS.map((key) => [key, { key, path: "wind", bytes }]));
      }
      if (!source?.size) return { error: "no-sounds" };
      if (installed && !installed.prepared) {
        const files = new Map<string, Uint8Array>();
        const prepared = new Map(source);
        for (const [key, sound] of source) {
          const bytes = files.get(sound.path) ?? prepareClipSound(sound.bytes);
          files.set(sound.path, bytes);
          prepared.set(key, { ...sound, bytes });
        }
        source = installed.prepared = prepared;
        const { doorSound } = await import("./radio/set.js");
        installed.cue = prepareClipSound(doorSound());
      }
      if (kind === "door") {
        const { doorSound } = await import("./radio/set.js");
        const bytes = installed?.cue ?? doorSound();
        source = new Map(source).set("door", { key: "door", path: "", bytes });
      }
      sounds = await createSounds({ sounds: source }, mixer, installed);
      if (installed && sounds) installed[kind] = sounds;
    }
    if (!sounds) return { error: "no-sounds" };
    const clip = await sounds.clip(body.answer, body.before, body.seen);
    if (typeof clip === "string") return { error: clip };
    return { type: clip.type, bytes: clip.bytes, transcript: clip.transcript };
  }
  const factory = await makers(body, account);
  if (body.kind === "line") {
    const { isVoiceStyle, SPEECH_MODEL } = await import("./radio/voices.js");
    if (!isVoiceStyle(body.voice) || typeof body.words !== "string" || !body.words.trim())
      throw new ConfigError("voice or words");
    const made = await factory.speak(
      [{ speaker: "Narrator", words: body.words, voice: { model: SPEECH_MODEL, id: body.voice } }],
      { signal },
    );
    if (!made.ok) return { error: made.error };
    const line = made.value[0]!;
    const checked = await factory.checkLine(line, { signal });
    if (!checked.ok) return { error: checked.error };
    if (checked.value !== "pass") return { error: checked.value };
    return { checked: true, type: line.mediaType, bytes: line.bytes, transcript: [line.words] };
  }
  if (!look?.radio) return { error: "no-radio" };
  const { createRadio, wantedRecordings } = await import("./radio/play.js");
  const { readySet, parseSet, soundSource } = await import("./radio/set.js");
  const set = body.set === undefined ? readySet() : await parseSet(body.set, read);
  if (body.listSounds === true) return { wanted: wantedRecordings(body, look.radio, set) };
  const recordings = new Map<string, MadeMedia>();
  const soundShelf: PaintingShelf = {
    async read(name) {
      const path = (body.kept as Header | undefined)?.[name];
      if (typeof path !== "string") return recordings.get(name);
      // The mixer detects the encoding from the file itself.
      return { bytes: await read(path), mediaType: "application/octet-stream" };
    },
    async put(name, recording) {
      recordings.set(name, recording);
    },
  };
  const radio = createRadio({
    factory,
    look: { ...look, radio: look.radio },
    mixer,
    sounds: soundSource(set, factory, soundShelf),
    shelf,
  });
  const result =
    body.kind === "play"
      ? await radio.play(holder, body, signal)
      : body.kind === "ambience"
        ? await radio.ambience(body, signal)
        : body.kind === "memory"
          ? await radio.memory(body.memory, signal)
          : undefined;
  if (result === undefined) throw new ConfigError("kind");
  const { audio, ...meta } =
    typeof result === "string"
      ? { error: result, audio: undefined }
      : "audio" in result
        ? result
        : { ...result, audio: undefined };
  const clip = audio === undefined ? undefined : Buffer.from(audio, "base64");
  if (!recordings.size) return clip ? { ...meta, bytes: clip } : meta;
  return {
    ...meta,
    length: clip?.length ?? 0,
    made: Array.from(recordings, ([name, { mediaType, bytes }]) => ({
      name,
      type: mediaType,
      length: bytes.length,
    })),
    bytes: Buffer.concat([
      ...(clip ? [clip] : []),
      ...Array.from(recordings.values(), (r) => r.bytes),
    ]),
  };
}

/** A free renderer keeps only the current installation. Paid commands never supply this cache. */
export type Installation = MixCache & {
  look?: Look;
  prepared?: Look["sounds"];
  cue?: Uint8Array;
  door?: Sounds;
  ordinary?: Sounds;
};

export async function run(
  job: string,
  body: Header,
  file: Uint8Array,
  ready?: () => void,
  report?: Report,
  installed?: Installation,
): Promise<Answer> {
  if (
    (job === "draw" || job === "paint") &&
    body.format !== undefined &&
    body.format !== "png" &&
    body.format !== "jpeg" &&
    body.format !== "webp"
  )
    throw new ConfigError("format");
  const free = job === "draw" || (job === "sound" && body.making === undefined);
  const account = budget(free ? 0 : body.limitMicrousd, body.limitCalls, report);
  const read = async (name: string) => {
    const value = (body.files as Header | undefined)?.[name];
    if (typeof value !== "string") throw new ConfigError("files");
    return Buffer.from(value, "base64");
  };
  if (job === "check") {
    const { check } = await import("./check.js");
    const result = await check(body, file, account.paid, account.failure);
    return { ...result, ...account.bill, spentMicrousd: account.spent() };
  }
  const look =
    installed?.look ?? (body.look === undefined ? undefined : await parseLook(body.look, read));
  if (installed && look) installed.look = look;
  if (job === "draw") return picture(body, look, undefined, ready);
  if (job === "paint" && body.making === undefined) throw new ConfigError("making");
  const answer =
    job === "paint"
      ? await picture(body, look, await makers(body, account))
      : job === "sound"
        ? await sound(body, look, account, read, ready, installed)
        : undefined;
  if (!answer) throw new ConfigError("job");
  return { ...answer, ...account.bill, spentMicrousd: account.spent() };
}
