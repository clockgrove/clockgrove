import type { Server } from "node:http";
import { fileURLToPath } from "node:url";
import { type BlobStore, type CredentialSource, openBlobStore } from "@clockgrove/grovestore";
import { noKnownImageMatcher } from "./adapters/none.js";
import type { TranscriptionBilling } from "./adapters/openai.js";
import { readAuthored } from "./authored.js";
import type { UploadChecks } from "./checks.js";
import { createDesk, type Desk } from "./desk.js";
import {
  groveAnswers,
  groveKeeper,
  groveLedger,
  groveShelf,
  groveUsedTokens,
  storesOverlap,
} from "./keep.js";
import {
  createPaintings,
  createSounds,
  createWhyStrips,
  loadPictures,
  type Pictures,
  type Sounds,
} from "./picture/index.js";
import type { Look } from "./picture/look.js";
import { DEFAULT_READER, type Maker } from "./ports.js";
import { createRadio, type Radio } from "./radio/play.js";
import { createDeskServer, DESK_PARTS, type DeskPart, MIN_OWNER_TOKEN_LENGTH } from "./server.js";
import { type TellWorld, tellWorld, worldUrl } from "./tell.js";
import { createTicketBook } from "./tickets.js";

type Env = Readonly<Record<string, string | undefined>>;

interface TokenPrice {
  readonly inputMicrousdPerToken: number;
  readonly outputMicrousdPerToken: number;
}

/** The upload part's checks: every one of them, each with its provider's key. */
export interface UploadsConfig {
  readonly allowUnmatchedPhotos?: boolean;
  readonly aws: {
    readonly region: string;
    readonly accessKeyId: string;
    readonly secretAccessKey: string;
    readonly sessionToken?: string;
  };
  readonly describe: { readonly apiKey: string; readonly model: string } & TokenPrice;
  readonly transcribe: {
    readonly apiKey: string;
    readonly model: string;
    readonly billing: TranscriptionBilling;
  };
  readonly judge: {
    readonly apiKey: string;
    readonly model: string;
    readonly priceUsdPerMTok: { readonly input: number; readonly output: number };
  };
}

/**
 * Everything the desk reads from its environment, checked at start. Each part asks only for what
 * it uses: drawn pictures need the two keys and the owner's token; uploads and making add the kept
 * store and the budget; uploads add the holding store and every check.
 */
export interface DeskConfig {
  readonly port: number;
  readonly parts: ReadonlySet<DeskPart>;
  readonly worldId: string;
  /** Where the world is reached, when its tickets don't say: a world on the owner's own machine. */
  readonly worldUrl?: string;
  readonly worldKey: Record<string, unknown>;
  readonly deskKey: Record<string, unknown>;
  readonly ownerToken: string;
  /** The owner's budget in µUSD; set exactly when uploads or making is on. */
  readonly budgetMicrousd?: number;
  /** The stores and the key GroveStore signs with; `holdUri` only with uploads. */
  readonly store?: {
    readonly holdUri?: string;
    readonly keepUri: string;
    readonly key: { readonly id: string; readonly secret: string };
  };
  /** The world's `picture/` directory with its look file; absent, pictures are the plain map. */
  readonly lookDir?: string;
  /** The files of the world's author with their index; absent, the desk has none of them. */
  readonly authoredDir?: string;
  readonly uploads?: UploadsConfig;
  /** Making pictures and sound through Assetgrove, on the gateway key. */
  readonly making?: MakingConfig & { readonly apiKey: string };
  /** The owner's own sound set, replacing the ready-made one; only with making. */
  readonly soundSetDir?: string;
}

interface MakingRoute {
  readonly model: string;
  readonly maxCostMicrousd: number;
}
export interface MakingConfig {
  readonly painter: MakingRoute;
  readonly sound: MakingRoute;
  readonly reader: MakingRoute;
  /** The radio play's speech and line check: the most per line, both or neither. */
  readonly speech?: { readonly maxCostMicrousd: number };
  readonly check?: { readonly maxCostMicrousd: number };
}

export class ConfigError extends Error {}

/**
 * What Assetgrove's `checkSpeech` reserves for the longest line it checks: $0.000256 and $0.0000096
 * for each of 30 seconds. A lower most would refuse a long line's check, and so its whole play.
 */
export const MIN_CHECK_MICROUSD = 544;

function json(text: string, name: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ConfigError(`${name} is not JSON`);
  }
}

function price(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    throw new ConfigError(`${name} is a price of zero or more`);
  return value;
}

function exactKeys(value: unknown, keys: readonly string[], name: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new ConfigError(`${name} is a JSON object`);
  const present = Object.keys(value);
  if (present.length !== keys.length || present.some((key) => !keys.includes(key)))
    throw new ConfigError(`${name} has exactly ${keys.join(", ")}`);
  return value as Record<string, unknown>;
}

function billing(text: string): TranscriptionBilling {
  const name = "MEDIA_DESK_TRANSCRIBE_BILLING";
  const value = json(text, name) as { kind?: unknown };
  if (value?.kind === "duration") {
    const { microusdPerMinute } = exactKeys(value, ["kind", "microusdPerMinute"], name);
    return { kind: "duration", microusdPerMinute: price(microusdPerMinute, name) };
  }
  if (value?.kind === "tokens") {
    const fields = exactKeys(
      value,
      ["kind", "inputMicrousdPerToken", "outputMicrousdPerToken"],
      name,
    );
    return {
      kind: "tokens",
      inputMicrousdPerToken: price(fields.inputMicrousdPerToken, name),
      outputMicrousdPerToken: price(fields.outputMicrousdPerToken, name),
    };
  }
  throw new ConfigError(`${name} states its kind: "duration" or "tokens"`);
}

function makingRoute(value: unknown, part: string, defaultModel?: string): MakingRoute {
  const name = `MEDIA_DESK_MAKING ${part}`;
  const named =
    defaultModel === undefined ||
    (typeof value === "object" && value !== null && Object.hasOwn(value, "model"));
  const route = exactKeys(value, named ? ["model", "maxMicrousd"] : ["maxMicrousd"], name);
  const chosen = named ? route.model : defaultModel;
  if (typeof chosen !== "string" || chosen.trim() === "")
    throw new ConfigError(`${name} names its model`);
  if (!Number.isSafeInteger(route.maxMicrousd) || (route.maxMicrousd as number) <= 0)
    throw new ConfigError(`${name} states maxMicrousd, a whole positive number of µUSD`);
  return { model: chosen, maxCostMicrousd: route.maxMicrousd as number };
}

/** Reads `MEDIA_DESK_MAKING`; the reader defaults to `DEFAULT_READER` and is never the painter. */
function readMaking(text: string): MakingConfig {
  const given = json(text, "MEDIA_DESK_MAKING");
  const speaks = typeof given === "object" && given !== null && Object.hasOwn(given, "speech");
  const parts = exactKeys(
    given,
    ["painter", "sound", "reader", ...(speaks ? ["speech", "check"] : [])],
    "MEDIA_DESK_MAKING",
  );
  // The look file's voices name the speech model, so a route here states only its most per line.
  const perLine = (value: unknown, part: string) => {
    const { maxMicrousd } = exactKeys(value, ["maxMicrousd"], `MEDIA_DESK_MAKING ${part}`);
    if (!Number.isSafeInteger(maxMicrousd) || (maxMicrousd as number) <= 0)
      throw new ConfigError(
        `MEDIA_DESK_MAKING ${part} states maxMicrousd, a whole positive number of µUSD`,
      );
    if (part === "check" && (maxMicrousd as number) < MIN_CHECK_MICROUSD)
      throw new ConfigError(
        `MEDIA_DESK_MAKING check states maxMicrousd of at least ${MIN_CHECK_MICROUSD}: Assetgrove's line check reserves that much for a 30-second line`,
      );
    return { maxCostMicrousd: maxMicrousd as number };
  };
  const config = {
    painter: makingRoute(parts.painter, "painter"),
    sound: makingRoute(parts.sound, "sound"),
    reader: makingRoute(parts.reader, "reader", DEFAULT_READER),
    ...(parts.speech === undefined
      ? {}
      : { speech: perLine(parts.speech, "speech"), check: perLine(parts.check, "check") }),
  };
  if (config.reader.model === config.painter.model)
    throw new ConfigError("MEDIA_DESK_MAKING reader must be a different model from the painter");
  return config;
}

function jwk(text: string, name: string, secret: boolean): Record<string, unknown> {
  const key = json(text, name) as Record<string, unknown>;
  if (key?.kty !== "OKP" || key.crv !== "Ed25519" || typeof key.x !== "string")
    throw new ConfigError(`${name} is an Ed25519 JWK`);
  if (secret !== (typeof key.d === "string"))
    throw new ConfigError(`${name} ${secret ? "holds" : "must not hold"} the private part`);
  return key;
}

/** Reads `MEDIA_DESK_PARTS`: the parts turned on, by name, comma-separated, at least one. */
function readParts(text: string): ReadonlySet<DeskPart> {
  const names = text.split(",").map((name) => name.trim());
  const unknown = names.filter((name) => !(DESK_PARTS as readonly string[]).includes(name));
  if (unknown.length > 0)
    throw new ConfigError(
      `MEDIA_DESK_PARTS names ${DESK_PARTS.join(", ")} only, not ${unknown.join(", ") || "an empty name"}`,
    );
  return new Set(names as DeskPart[]);
}

/**
 * Reads the desk's configuration. `MEDIA_DESK_PARTS` says which parts are on, and only their
 * settings are read: each one they need must be present and non-empty, and a missing one is named
 * with the parts that need it, never its value. Uploads need every check's key, so none can be
 * left out. Uploads and making need a budget, a whole number of µUSD, with no default. Adapters
 * are built from credentials, a region and prices only: no ready-made client or retry setting is
 * read.
 */
export function readConfig(env: Env): DeskConfig {
  const partsText = env.MEDIA_DESK_PARTS;
  if (partsText === undefined || partsText.trim() === "")
    throw new ConfigError(
      `Missing or empty: MEDIA_DESK_PARTS (name the parts that are on: ${DESK_PARTS.join(", ")})`,
    );
  const parts = readParts(partsText);
  const uploads = parts.has("uploads");
  const making = parts.has("making");
  const missing = new Map<string, DeskPart[] | "desk">();
  const need = (name: string, ...by: DeskPart[]): string => {
    const value = env[name];
    if (value !== undefined && value.trim() !== "") return value;
    missing.set(name, by.length === 0 ? "desk" : by.filter((part) => parts.has(part)));
    return "";
  };
  // Shared by uploads and making: the kept store, its key, the budget and the gateway key.
  const paid: DeskPart[] = ["uploads", "making"];
  const names = {
    worldId: need("MEDIA_DESK_WORLD"),
    worldKey: need("MEDIA_DESK_WORLD_PUBLIC_JWK"),
    deskKey: need("MEDIA_DESK_PRIVATE_JWK"),
    ownerToken: need("MEDIA_DESK_OWNER_TOKEN"),
    ...(uploads || making
      ? {
          keepUri: need("MEDIA_DESK_KEEP_URI", ...paid),
          storeKeyId: need("MEDIA_DESK_STORE_ACCESS_KEY_ID", ...paid),
          storeSecret: need("MEDIA_DESK_STORE_SECRET_ACCESS_KEY", ...paid),
          budget: need("MEDIA_DESK_BUDGET_MICROUSD", ...paid),
          gatewayKey: need("AI_GATEWAY_API_KEY", ...paid),
        }
      : {}),
    ...(uploads
      ? {
          holdUri: need("MEDIA_DESK_HOLD_URI", "uploads"),
          region: need("AWS_REGION", "uploads"),
          accessKeyId: need("AWS_ACCESS_KEY_ID", "uploads"),
          secretAccessKey: need("AWS_SECRET_ACCESS_KEY", "uploads"),
          anthropicKey: need("ANTHROPIC_API_KEY", "uploads"),
          describeModel: need("MEDIA_DESK_DESCRIBE_MODEL", "uploads"),
          describePrice: need("MEDIA_DESK_DESCRIBE_PRICE", "uploads"),
          openaiKey: need("OPENAI_API_KEY", "uploads"),
          transcribeModel: need("MEDIA_DESK_TRANSCRIBE_MODEL", "uploads"),
          transcribeBilling: need("MEDIA_DESK_TRANSCRIBE_BILLING", "uploads"),
          judgeModel: need("MEDIA_DESK_JUDGE_MODEL", "uploads"),
          judgePrice: need("MEDIA_DESK_JUDGE_PRICE_USD_PER_MTOK", "uploads"),
        }
      : {}),
    ...(making ? { making: need("MEDIA_DESK_MAKING", "making") } : {}),
  };
  if (missing.size > 0)
    throw new ConfigError(
      `Missing or empty: ${[...missing.keys()]
        .sort()
        .map((name) => {
          const by = missing.get(name);
          return by === "desk" ? name : `${name} (${by?.join(", ")})`;
        })
        .join(", ")}`,
    );

  const port = Number(env.MEDIA_DESK_PORT ?? "8080");
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new ConfigError("MEDIA_DESK_PORT is a port number");
  if (names.ownerToken.trim().length < MIN_OWNER_TOKEN_LENGTH)
    throw new ConfigError(
      `MEDIA_DESK_OWNER_TOKEN has at least ${MIN_OWNER_TOKEN_LENGTH} characters`,
    );
  storesApart(names.holdUri, names.keepUri);
  const reachedAt = env.MEDIA_DESK_WORLD_URL?.trim();
  if (reachedAt && worldUrl(reachedAt) === undefined)
    throw new ConfigError("MEDIA_DESK_WORLD_URL is an https URL, or http on this machine");
  const lookDir = env.MEDIA_DESK_LOOK_DIR;
  const soundSetDir = env.MEDIA_DESK_SOUND_SET;
  const authoredDir = env.MEDIA_DESK_AUTHORED_DIR?.trim();
  return {
    port,
    parts,
    worldId: names.worldId,
    ...(reachedAt ? { worldUrl: reachedAt } : {}),
    worldKey: jwk(names.worldKey, "MEDIA_DESK_WORLD_PUBLIC_JWK", false),
    deskKey: jwk(names.deskKey, "MEDIA_DESK_PRIVATE_JWK", true),
    ownerToken: names.ownerToken,
    ...((parts.has("pictures") || making) && lookDir !== undefined && lookDir.trim() !== ""
      ? { lookDir }
      : {}),
    ...(authoredDir ? { authoredDir } : {}),
    ...(making && soundSetDir !== undefined && soundSetDir.trim() !== "" ? { soundSetDir } : {}),
    ...(names.budget === undefined ? {} : { budgetMicrousd: budget(names.budget) }),
    ...(names.keepUri === undefined || names.storeKeyId === undefined
      ? {}
      : {
          store: {
            ...(names.holdUri === undefined ? {} : { holdUri: names.holdUri }),
            keepUri: names.keepUri,
            key: { id: names.storeKeyId, secret: names.storeSecret ?? "" },
          },
        }),
    ...(names.region === undefined
      ? {}
      : {
          uploads: uploadsConfig(env, {
            region: names.region,
            accessKeyId: names.accessKeyId ?? "",
            secretAccessKey: names.secretAccessKey ?? "",
            anthropicKey: names.anthropicKey ?? "",
            describeModel: names.describeModel ?? "",
            describePrice: names.describePrice ?? "",
            openaiKey: names.openaiKey ?? "",
            transcribeModel: names.transcribeModel ?? "",
            transcribeBilling: names.transcribeBilling ?? "",
            gatewayKey: names.gatewayKey ?? "",
            judgeModel: names.judgeModel ?? "",
            judgePrice: names.judgePrice ?? "",
          }),
        }),
    ...(names.making === undefined
      ? {}
      : { making: { ...readMaking(names.making), apiKey: names.gatewayKey ?? "" } }),
  };
}

function budget(text: string): number {
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)))
    throw new ConfigError("MEDIA_DESK_BUDGET_MICROUSD is a whole number of µUSD");
  return Number(text);
}

/** Refuses a holding place that is the kept place, or inside it or around it. */
function storesApart(holdUri: string | undefined, keepUri: string | undefined): void {
  if (holdUri === undefined || keepUri === undefined) return;
  let overlap: boolean;
  try {
    overlap = storesOverlap(holdUri, keepUri);
  } catch {
    throw new ConfigError("MEDIA_DESK_HOLD_URI and MEDIA_DESK_KEEP_URI are store URIs");
  }
  // The holding place is swept and expires after a day: the kept place can't be in it, nor it in
  // the kept place.
  if (overlap)
    throw new ConfigError(
      "MEDIA_DESK_HOLD_URI and MEDIA_DESK_KEEP_URI name different places, neither inside the other",
    );
}

function uploadsConfig(env: Env, names: Readonly<Record<string, string>>): UploadsConfig {
  const value = (name: string) => names[name] ?? "";
  const describePrice = exactKeys(
    json(value("describePrice"), "MEDIA_DESK_DESCRIBE_PRICE"),
    ["inputMicrousdPerToken", "outputMicrousdPerToken"],
    "MEDIA_DESK_DESCRIBE_PRICE",
  );
  const judgePrice = exactKeys(
    json(value("judgePrice"), "MEDIA_DESK_JUDGE_PRICE_USD_PER_MTOK"),
    ["input", "output"],
    "MEDIA_DESK_JUDGE_PRICE_USD_PER_MTOK",
  );
  const sessionToken = env.AWS_SESSION_TOKEN;
  return {
    allowUnmatchedPhotos: env.MEDIA_DESK_ALLOW_UNMATCHED_PHOTOS === "true",
    aws: {
      region: value("region"),
      accessKeyId: value("accessKeyId"),
      secretAccessKey: value("secretAccessKey"),
      ...(sessionToken === undefined || sessionToken === "" ? {} : { sessionToken }),
    },
    describe: {
      apiKey: value("anthropicKey"),
      model: value("describeModel"),
      inputMicrousdPerToken: price(
        describePrice.inputMicrousdPerToken,
        "MEDIA_DESK_DESCRIBE_PRICE",
      ),
      outputMicrousdPerToken: price(
        describePrice.outputMicrousdPerToken,
        "MEDIA_DESK_DESCRIBE_PRICE",
      ),
    },
    transcribe: {
      apiKey: value("openaiKey"),
      model: value("transcribeModel"),
      billing: billing(value("transcribeBilling")),
    },
    judge: {
      apiKey: value("gatewayKey"),
      model: value("judgeModel"),
      priceUsdPerMTok: {
        input: price(judgePrice.input, "MEDIA_DESK_JUDGE_PRICE_USD_PER_MTOK"),
        output: price(judgePrice.output, "MEDIA_DESK_JUDGE_PRICE_USD_PER_MTOK"),
      },
    },
  };
}

/** Schemes whose stores keep no versions: a delete there removes the only copy. */
const UNVERSIONED_SCHEMES: ReadonlySet<string> = new Set(["file", "memory"]);

/**
 * True when a delete in this store removes the file for good: the store reports versioning off,
 * or it is a local store that keeps no versions. A bucket whose versioning is on or can't be read
 * would keep each erased file as an older version.
 */
export function erasesForGood(description: { scheme: string; versioning?: string }): boolean {
  if (description.versioning === "off") return true;
  return description.versioning === undefined && UNVERSIONED_SCHEMES.has(description.scheme);
}

/**
 * Opens a store with the desk's store key and checks it can do what the desk needs of it. The key
 * is offered to an `s3` store (AWS S3 or Cloudflare R2) only.
 */
export async function openDeskStore(uri: string, key?: NonNullable<DeskConfig["store"]>["key"]) {
  const storeKey: CredentialSource = {
    name: "media-desk-store-key",
    resolve: async (request) =>
      key !== undefined && request.scheme === "s3" && request.accepts.includes("key")
        ? { kind: "key", id: key.id, secret: key.secret }
        : undefined,
  };
  const store = await openBlobStore(uri, { credentialSources: [storeKey] });
  const description = await store.describe();
  if (!erasesForGood(description))
    throw new ConfigError(
      `The store ${uri} must report versioning off: on a versioned bucket an erased file stays readable`,
    );
  const { operations } = description;
  const can = (operation: "list" | "remove") => operations?.[operation]?.state !== "unsupported";
  if (!store.list || !store.removeIf || !can("list") || !can("remove"))
    throw new ConfigError(`The store ${uri} can't list and remove`);
  return store;
}

/** Loads Assetgrove's library for sounds only when the world's look file gives some. */
async function loadSounds(pictures: Pictures): Promise<Sounds | undefined> {
  if (pictures.look === undefined || pictures.look.sounds.size === 0) return undefined;
  const { assetgroveMixer } = await import("./adapters/assetgrove.js");
  return createSounds(pictures.look, assetgroveMixer());
}

/** Loads Assetgrove's library only for a desk with making turned on. */
async function loadMaker(config: DeskConfig): Promise<Maker | undefined> {
  if (config.making === undefined) return undefined;
  const { assetgroveMaker } = await import("./adapters/assetgrove.js");
  return assetgroveMaker(config.making);
}

/** The look file alone, for a desk with making but not pictures. */
async function readLookDir(directory: string): Promise<Look> {
  return (await loadPictures(directory)).look as Look;
}

/**
 * The radio play, only with making on and a look file that gives `radio`; its sounds come from the
 * owner's set or the ready-made one, and made ones are kept in the kept store.
 */
async function loadRadio(
  config: DeskConfig,
  desk: Desk,
  look: Look | undefined,
  kept: BlobStore,
): Promise<Radio | undefined> {
  if (config.making === undefined || look?.radio === undefined) return undefined;
  const [{ assetgroveMixer }, set] = await Promise.all([
    import("./adapters/assetgrove.js"),
    import("./radio/set.js"),
  ]);
  const sounds =
    config.soundSetDir === undefined ? set.readySet() : await set.readSet(config.soundSetDir);
  return createRadio({
    desk,
    look: { ...look, radio: look.radio },
    mixer: assetgroveMixer(),
    sounds: set.soundSource(sounds, desk, groveShelf(kept, "sounds")),
    shelf: groveShelf(kept, "radio"),
  });
}

/** A check of a part that is off: the server answers that part's routes off before any reaches it. */
const partOff = () => Promise.reject(new Error("uploads are off"));
const offChecks: UploadChecks = {
  classifier: { classify: partOff },
  describer: { describe: partOff },
  transcriber: { transcribe: partOff },
  decider: { pick: partOff },
};

/** Loads the upload checks and their providers only for a desk with uploads turned on. */
async function loadChecks(config: DeskConfig): Promise<UploadChecks> {
  if (config.uploads === undefined) return offChecks;
  const { uploadChecks } = await import("./checks.js");
  return uploadChecks(config.uploads, config.worldId);
}

export interface RunningDesk {
  readonly desk: Desk;
  readonly server: Server;
  stop(): Promise<void>;
}

/**
 * Composes the desk from its configuration and stores, and starts its HTTP server. A desk with
 * drawn pictures alone keeps nothing and spends nothing: without stores, its used tokens and ledger
 * are held in memory.
 */
export async function startDesk(
  config: DeskConfig,
  stores?: { readonly hold: BlobStore; readonly kept: BlobStore },
  tell: TellWorld = tellWorld(config.worldUrl),
): Promise<RunningDesk> {
  // A named look directory that can't be read stops the start before anything else runs.
  const pictures = config.parts.has("pictures") ? await loadPictures(config.lookDir) : undefined;
  const look =
    pictures?.look ??
    (config.lookDir === undefined ? undefined : await readLookDir(config.lookDir));
  const authored =
    config.authoredDir === undefined ? undefined : await readAuthored(config.authoredDir);
  const { hold, kept } = stores ?? {
    hold: await openBlobStore("memory:media-desk-hold"),
    kept: await openBlobStore("memory:media-desk-kept"),
  };
  const sounds = pictures === undefined ? undefined : await loadSounds(pictures);
  const usedTokens = groveUsedTokens(kept);
  const answers = groveAnswers(kept);
  const tickets = createTicketBook({
    worldKey: config.worldKey,
    deskKey: config.deskKey,
    used: usedTokens,
  });
  const checks = await loadChecks(config);
  const maker = await loadMaker(config);
  const desk = await createDesk({
    tickets,
    matcher: noKnownImageMatcher,
    allowUnmatchedPhotos: config.uploads?.allowUnmatchedPhotos === true,
    ...checks,
    keeper: groveKeeper({ hold, kept }),
    ledger: groveLedger(kept),
    answers,
    tellWorld: tell,
    ...(authored === undefined ? {} : { authored }),
    // Drawn pictures alone cost nothing, and take no budget.
    budgetMicrousd: config.budgetMicrousd ?? Number.POSITIVE_INFINITY,
    ...(maker === undefined ? {} : { maker }),
  });
  const radio = await loadRadio(config, desk, look, kept);
  // Paintings only with making on; without it `/paintings`, `/strips` and `/why-strips` are not routes.
  const paintings =
    maker === undefined
      ? undefined
      : createPaintings({ desk, look: pictures?.look, shelf: groveShelf(kept) });
  const whyStrips =
    maker === undefined
      ? undefined
      : createWhyStrips({ desk, look: pictures?.look, shelf: groveShelf(kept, "strips") });
  const server = createDeskServer(desk, {
    ownerToken: config.ownerToken,
    parts: config.parts,
    ...(pictures === undefined ? {} : { pictures }),
    ...(paintings === undefined ? {} : { paintings }),
    ...(whyStrips === undefined ? {} : { whyStrips }),
    ...(sounds === undefined ? {} : { sounds }),
    ...(radio === undefined ? {} : { radio }),
  });
  const tidy = setInterval(() => {
    void usedTokens.sweep(Date.now()).catch(() => undefined);
    void answers.sweep(Date.now()).catch(() => undefined);
  }, 60_000);
  tidy.unref();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, () => resolve());
  });
  return {
    desk,
    server,
    async stop() {
      clearInterval(tidy);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await desk.close();
    },
  };
}

async function main(): Promise<void> {
  const config = readConfig(process.env);
  const { store } = config;
  const running = await startDesk(
    config,
    store === undefined
      ? undefined
      : {
          // Making keeps nothing it holds: its holding place is the process's own.
          hold:
            store.holdUri === undefined
              ? await openBlobStore("memory:media-desk-hold")
              : await openDeskStore(store.holdUri, store.key),
          kept: await openDeskStore(store.keepUri, store.key),
        },
  );
  console.log(
    JSON.stringify({ event: "media-desk-started", port: config.port, parts: [...config.parts] }),
  );
  const stop = () => {
    running.stop().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    // A configuration error names the setting, never its value.
    console.error(
      error instanceof ConfigError
        ? error.message
        : `The media desk failed to start: ${error instanceof Error ? error.name : "unknown"}`,
    );
    process.exit(1);
  });
}
