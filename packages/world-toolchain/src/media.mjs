import { createReadStream, existsSync } from "node:fs";
import { access, constants, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, normalize, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { parseArgs } from "node:util";
import { runCheck, runMedia } from "../../../apps/media-factory/runner.mjs";
import { factorySettings } from "../../../infra/media-factory.ts";
import { mediaProviderMessage } from "../../contracts/src/media.ts";
import { privateGameCommand } from "../../simulator/cli/commands/winnability.ts";
import { succeed } from "../../simulator/cli/envelope.ts";
import { createPrivateGameWorld } from "../../simulator/src/index.ts";
import { resolveMediaFactory } from "./media-factory.mjs";
import { paintScenes } from "./scenes.mjs";

// The routes from docs/protocols/settings.md. Only the caller can set the total.
const making = {
  painter: { model: "openai/gpt-image-2.6-sunburst", maxMicrousd: 300000 },
  reader: { maxMicrousd: 30000 },
  sound: { model: "elevenlabs/eleven-text-to-sound-v3", maxMicrousd: 20000 },
  speech: { maxMicrousd: 5000 },
  check: { maxMicrousd: 544 },
};

/** @param {string} pack @param {string | undefined} place */
async function world(pack, place) {
  const result = await privateGameCommand(({ policy, state }) => {
    if (!place) {
      const f = policy.bringing?.filters;
      return succeed(f && { violence: f.violence, hate: f.hate, words: f.badLanguage });
    }
    const matches = policy.spaces.filter((s) => s.name === place || s.id === place);
    if (matches.length !== 1) throw new Error("Use a unique place name or id from " + pack);
    const issuer = { issue: () => ({ gameId: "media-preview", guestId: "preview-visitor" }) };
    const game = createPrivateGameWorld(
      { state, policy: { ...policy, entrySpaceId: matches[0].id } },
      issuer,
    );
    return succeed(game.start(issuer).read());
  }).run({ "--pack": pack });
  if (result.refusal) throw new Error(result.refusal.message);
  return result.result;
}

/** @param {string | undefined} file */
async function style(file, scenes = false) {
  const path =
    file ??
    ["picture/style.json", "picture/look.json", "style.json", "look.json"].find((p) =>
      existsSync(p),
    );
  const raw = scenes && !file && process.env.WORLD_MEDIA;
  if (!path && !raw) return {};
  const input = JSON.parse(raw || (await readFile(String(path), "utf8")));
  if (scenes && (raw || input.look || input.paid || input.files))
    return factorySettings.parse(input);
  if (!path) return {};
  // create-clockgrove also keeps an Assetgrove design brief at the root.
  if (!file && path === "look.json" && input.perspectiveDescription && !input.kind) return {};
  if (input.look) return { look: input.look, files: input.files, set: input.set };
  const root = await realpath(dirname(path));
  /** @type {Record<string,string>} */
  const files = {};
  for (const key of [...Object.values(input.pieces ?? {}), ...Object.values(input.sounds ?? {})]) {
    if (typeof key !== "string") throw new Error("Expected a relative asset path");
    const asset = await realpath(resolve(root, key));
    if (!asset.startsWith(root + sep)) throw new Error("Asset outside the look directory");
    files[normalize(key)] = await readFile(asset, "base64");
  }
  return { look: input, files };
}

/** @param {string[]} args */
export async function media(args) {
  if (args[0] === "scenes") {
    const { values } = parseArgs({
      args: args.slice(1),
      options: {
        pack: { type: "string" },
        "media-file": { type: "string" },
        repaint: { type: "string" },
        "limit-microusd": { type: "string" },
        "referee-script": { type: "string" },
      },
    });
    const raw = values["limit-microusd"];
    if (!raw || !/^\d+$/u.test(raw) || !Number.isSafeInteger(Number(raw)))
      throw new Error(
        "Provide --limit-microusd (whole millionths of a US dollar). Spent 0 micro-USD.",
      );
    const pack = values.pack ?? (existsSync("manifest.json") ? "." : "pack");
    const { paid, ...art } = await style(values["media-file"], true);
    return paintScenes(
      pack,
      Number(raw),
      art,
      paid?.making ?? making,
      values.repaint,
      values["referee-script"],
    );
  }
  const {
    positionals: [action, subject, ...extra],
    values,
  } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      pack: { type: "string" },
      out: { type: "string" },
      "media-file": { type: "string" },
      "limit-microusd": { type: "string" },
      "allow-unmatched-photos": { type: "boolean" },
      voice: { type: "string" },
    },
  });
  if (
    !["draw", "paint", "sound", "line", "check"].includes(action) ||
    !subject?.trim() ||
    extra.length
  )
    throw new Error("Use draw, paint or sound PLACE, line WORDS or check FILE");
  const check = action === "check";
  const photo = check && !/\.(m4a|mp4|wav|mp3|ogg|aac|webm|flac)$/iu.test(subject);
  const paid = action === "paint" || action === "line";
  const raw = values["limit-microusd"];
  const limitMicrousd = Number(raw ?? 0);
  const gatewayKey = process.env.AI_GATEWAY_API_KEY?.trim();
  const missing = [];
  /** @type {NodeJS.ProcessEnv} */
  const credentials = {};
  if ((paid && !raw) || !/^\d+$/u.test(raw ?? "0") || !Number.isSafeInteger(limitMicrousd))
    missing.push("--limit-microusd (whole millionths of a US dollar)");
  if (paid || (check && limitMicrousd > 0 && (!photo || values["allow-unmatched-photos"]))) {
    if (!gatewayKey) missing.push("AI_GATEWAY_API_KEY");
    else credentials.AI_GATEWAY_API_KEY = gatewayKey;
    if (photo) {
      for (const name of [
        "ANTHROPIC_API_KEY",
        "AWS_REGION",
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
      ])
        if (!process.env[name]?.trim()) missing.push(name);
        else credentials[name] = process.env[name];
      if (process.env.AWS_SESSION_TOKEN)
        credentials.AWS_SESSION_TOKEN = process.env.AWS_SESSION_TOKEN;
    }
  }
  if (missing.length) throw new Error("Provide " + missing.join(" and ") + ". Spent 0 micro-USD.");
  if (check) await access(subject, constants.R_OK);
  if (paid) {
    // The provider chooses the format. Check possible collisions before buying.
    const candidates = values.out
      ? [values.out]
      : action === "line"
        ? ["line.wav", "line.mp3", "line.bin"]
        : ["paint.png", "paint.jpg", "paint.webp", "paint.bin"];
    if (candidates.some((path) => existsSync(path)))
      throw new Error("Choose a fresh --out path. Spent 0 micro-USD.");
    await access(dirname(candidates[0]), constants.W_OK);
  }
  const pack = values.pack ?? (existsSync("manifest.json") ? "." : "pack");
  /** @type {Record<string,unknown>} */
  let body;
  if (check) {
    const filters =
      values.pack || existsSync(resolve(pack, "manifest.json"))
        ? await world(pack, undefined)
        : undefined;
    // Factory upload examples and the Sonnet rates used by the desk adapter.
    body = {
      kind: photo ? "photo" : "sound",
      mode: "open",
      keep: "words",
      preview: true,
      limitMicrousd,
      allowUnmatchedPhotos: values["allow-unmatched-photos"],
      filters: filters ?? { violence: false, hate: false, words: null },
      judge: { model: "openai/gpt-4.1-mini", input: 0.4, output: 1.6 },
      transcribe: "deepgram/nova-3",
      billing: { kind: "duration", microusdPerMinute: 260000 / 60 },
      describe: {
        model: "claude-sonnet-4-5",
        inputMicrousdPerToken: 3,
        outputMicrousdPerToken: 15,
      },
    };
  } else if (action === "line") {
    body = { kind: "line", voice: values.voice ?? "luna", words: subject, making, limitMicrousd };
  } else {
    const answer = await world(pack, subject);
    const art = await style(values["media-file"]);
    body = {
      ...art,
      answer,
      ...(paid ? { making, limitMicrousd } : {}),
      ...(action === "sound"
        ? { kind: art.look?.radio && !art.look.sounds ? "ambience" : "clip", preview: true }
        : {}),
    };
  }
  const executable = await resolveMediaFactory(resolve(import.meta.dirname, "../package.json"));
  const frame = Buffer.from(JSON.stringify(body) + "\n");
  const job = action === "line" ? "sound" : action;
  async function* upload() {
    yield frame;
    yield* createReadStream(subject);
  }
  let receipt = false;
  try {
    const output = check
      ? await runCheck(
          Readable.from(upload()),
          credentials,
          new AbortController().signal,
          executable,
        )
      : await runMedia(job, frame, { executable, ...(paid && gatewayKey ? { gatewayKey } : {}) });
    const end = output.indexOf(10);
    const result = JSON.parse(output.subarray(0, end).toString());
    if (paid || check) console.log("Spent", result.spentMicrousd, "micro-USD");
    receipt = true;
    const message = mediaProviderMessage(result.providerRefusal);
    if (message) console.error(message);
    if (check && result.reason) return console.log(result.reason);
    if (result.error) throw new Error(result.error);
    if (check) return console.log(result.words);
    if (result.painted === false) console.log("Showing drawing instead:", result.why);
    if (result.alt) console.log(result.alt);
    for (const line of result.transcript ?? [])
      console.log(typeof line === "string" ? line : (line.words ?? line.name));
    const bytes = output.subarray(end + 1);
    if (!bytes.length) throw new Error("No media returned");
    const file =
      values.out ??
      action +
        "." +
        ({
          "audio/mpeg": "mp3",
          "audio/wav": "wav",
          "image/jpeg": "jpg",
          "image/webp": "webp",
          "image/png": "png",
        }[String(result.type)] ?? "bin");
    await writeFile(file, bytes, { flag: "wx" });
    console.log("Saved", file);
  } finally {
    if (!receipt && (paid || check)) console.error("Spent unknown. Keep the full limit reserved.");
  }
}
