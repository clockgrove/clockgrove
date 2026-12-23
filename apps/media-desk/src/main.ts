import type { Server } from "node:http";
import { fileURLToPath } from "node:url";
import { type BlobStore, type CredentialSource, openBlobStore } from "@clockgrove/grovestore";
import {
  AiSdkDecisionAdapter,
  createModelGateway,
  decisionAlias,
  InMemoryModelBudget,
} from "@clockgrove/model-gateway";
import { anthropicDescriber } from "./adapters/anthropic.js";
import { gatewayJudge } from "./adapters/judge.js";
import { noKnownImageMatcher } from "./adapters/none.js";
import { openaiTranscriber, type TranscriptionBilling } from "./adapters/openai.js";
import { rekognitionClassifier } from "./adapters/rekognition.js";
import { createDesk, type Desk } from "./desk.js";
import {
  groveKeeper,
  groveLedger,
  grovePageAnswers,
  groveShelf,
  groveUsedTokens,
  storesOverlap,
} from "./keep.js";
import {
  createPaintings,
  createSounds,
  loadPictures,
  type Pictures,
  type Sounds,
} from "./picture/index.js";
import { DEFAULT_READER, type Maker } from "./ports.js";
import { createDeskServer, MIN_OWNER_TOKEN_LENGTH } from "./server.js";
import { createTicketBook } from "./tickets.js";
import { MEDIA_WORDS_POLICY } from "./words.js";

type Env = Readonly<Record<string, string | undefined>>;

interface TokenPrice {
  readonly inputMicrousdPerToken: number;
  readonly outputMicrousdPerToken: number;
}

/** Everything the desk reads from its environment, checked at start. */
export interface DeskConfig {
  readonly port: number;
  readonly holdUri: string;
  readonly keepUri: string;
  /** The key GroveStore signs the owner's bucket requests with, apart from Rekognition's. */
  readonly storeKey: { readonly id: string; readonly secret: string };
  readonly worldId: string;
  readonly worldKey: Record<string, unknown>;
  readonly deskKey: Record<string, unknown>;
  readonly ownerToken: string;
  readonly budgetMicrousd: number;
  /** The world's `picture/` directory with its look file; absent, pictures are the plain map. */
  readonly lookDir?: string;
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
  /** Making pictures and sound through Assetgrove, on the judge's gateway key; absent, off. */
  readonly making?: MakingConfig;
}

interface MakingRoute {
  readonly model: string;
  readonly maxCostMicrousd: number;
}
export interface MakingConfig {
  readonly painter: MakingRoute;
  readonly sound: MakingRoute;
  readonly reader: MakingRoute;
}

export class ConfigError extends Error {}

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
function making(text: string): MakingConfig {
  const parts = exactKeys(
    json(text, "MEDIA_DESK_MAKING"),
    ["painter", "sound", "reader"],
    "MEDIA_DESK_MAKING",
  );
  const config = {
    painter: makingRoute(parts.painter, "painter"),
    sound: makingRoute(parts.sound, "sound"),
    reader: makingRoute(parts.reader, "reader", DEFAULT_READER),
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

/**
 * Reads the desk's configuration. Every secret must be present and non-empty, the transcription
 * model's billing must be stated, and the budget must be a whole number of µUSD. Adapters are built
 * from credentials, a region and prices only: no ready-made client or retry setting is read.
 */
export function readConfig(env: Env): DeskConfig {
  const missing: string[] = [];
  const need = (name: string): string => {
    const value = env[name];
    if (value === undefined || value.trim() === "") {
      missing.push(name);
      return "";
    }
    return value;
  };
  const names = {
    holdUri: need("MEDIA_DESK_HOLD_URI"),
    keepUri: need("MEDIA_DESK_KEEP_URI"),
    storeKeyId: need("MEDIA_DESK_STORE_ACCESS_KEY_ID"),
    storeSecret: need("MEDIA_DESK_STORE_SECRET_ACCESS_KEY"),
    worldId: need("MEDIA_DESK_WORLD"),
    worldKey: need("MEDIA_DESK_WORLD_PUBLIC_JWK"),
    deskKey: need("MEDIA_DESK_PRIVATE_JWK"),
    ownerToken: need("MEDIA_DESK_OWNER_TOKEN"),
    budget: need("MEDIA_DESK_BUDGET_MICROUSD"),
    region: need("AWS_REGION"),
    accessKeyId: need("AWS_ACCESS_KEY_ID"),
    secretAccessKey: need("AWS_SECRET_ACCESS_KEY"),
    anthropicKey: need("ANTHROPIC_API_KEY"),
    describeModel: need("MEDIA_DESK_DESCRIBE_MODEL"),
    describePrice: need("MEDIA_DESK_DESCRIBE_PRICE"),
    openaiKey: need("OPENAI_API_KEY"),
    transcribeModel: need("MEDIA_DESK_TRANSCRIBE_MODEL"),
    transcribeBilling: need("MEDIA_DESK_TRANSCRIBE_BILLING"),
    gatewayKey: need("AI_GATEWAY_API_KEY"),
    judgeModel: need("MEDIA_DESK_JUDGE_MODEL"),
    judgePrice: need("MEDIA_DESK_JUDGE_PRICE_USD_PER_MTOK"),
  };
  if (missing.length > 0) throw new ConfigError(`Missing or empty: ${missing.join(", ")}`);

  let overlap: boolean;
  try {
    overlap = storesOverlap(names.holdUri, names.keepUri);
  } catch {
    throw new ConfigError("MEDIA_DESK_HOLD_URI and MEDIA_DESK_KEEP_URI are store URIs");
  }
  // The holding place is swept and expires after a day: the kept place can't be in it, nor it in
  // the kept place.
  if (overlap)
    throw new ConfigError(
      "MEDIA_DESK_HOLD_URI and MEDIA_DESK_KEEP_URI name different places, neither inside the other",
    );
  const port = Number(env.MEDIA_DESK_PORT ?? "8080");
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new ConfigError("MEDIA_DESK_PORT is a port number");
  if (!/^\d+$/.test(names.budget) || !Number.isSafeInteger(Number(names.budget)))
    throw new ConfigError("MEDIA_DESK_BUDGET_MICROUSD is a whole number of µUSD");
  if (names.ownerToken.trim().length < MIN_OWNER_TOKEN_LENGTH)
    throw new ConfigError(
      `MEDIA_DESK_OWNER_TOKEN has at least ${MIN_OWNER_TOKEN_LENGTH} characters`,
    );
  const describePrice = exactKeys(
    json(names.describePrice, "MEDIA_DESK_DESCRIBE_PRICE"),
    ["inputMicrousdPerToken", "outputMicrousdPerToken"],
    "MEDIA_DESK_DESCRIBE_PRICE",
  );
  const judgePrice = exactKeys(
    json(names.judgePrice, "MEDIA_DESK_JUDGE_PRICE_USD_PER_MTOK"),
    ["input", "output"],
    "MEDIA_DESK_JUDGE_PRICE_USD_PER_MTOK",
  );
  const sessionToken = env.AWS_SESSION_TOKEN;
  const lookDir = env.MEDIA_DESK_LOOK_DIR;
  const makingText = env.MEDIA_DESK_MAKING;
  return {
    port,
    holdUri: names.holdUri,
    keepUri: names.keepUri,
    storeKey: { id: names.storeKeyId, secret: names.storeSecret },
    worldId: names.worldId,
    worldKey: jwk(names.worldKey, "MEDIA_DESK_WORLD_PUBLIC_JWK", false),
    deskKey: jwk(names.deskKey, "MEDIA_DESK_PRIVATE_JWK", true),
    ownerToken: names.ownerToken,
    budgetMicrousd: Number(names.budget),
    ...(lookDir === undefined || lookDir.trim() === "" ? {} : { lookDir }),
    ...(makingText === undefined || makingText.trim() === "" ? {} : { making: making(makingText) }),
    aws: {
      region: names.region,
      accessKeyId: names.accessKeyId,
      secretAccessKey: names.secretAccessKey,
      ...(sessionToken === undefined || sessionToken === "" ? {} : { sessionToken }),
    },
    describe: {
      apiKey: names.anthropicKey,
      model: names.describeModel,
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
      apiKey: names.openaiKey,
      model: names.transcribeModel,
      billing: billing(names.transcribeBilling),
    },
    judge: {
      apiKey: names.gatewayKey,
      model: names.judgeModel,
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
export async function openDeskStore(
  uri: string,
  needs: { readonly share: boolean },
  key?: DeskConfig["storeKey"],
) {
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
  const can = (operation: "list" | "remove" | "share") =>
    operations?.[operation]?.state !== "unsupported";
  if (!store.list || !store.removeIf || !can("list") || !can("remove"))
    throw new ConfigError(`The store ${uri} can't list and remove`);
  if (needs.share && (!store.share || !can("share")))
    throw new ConfigError(`The store ${uri} can't share links; use an s3, az or gs store`);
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
  return assetgroveMaker({ ...config.making, apiKey: config.judge.apiKey });
}

export interface RunningDesk {
  readonly desk: Desk;
  readonly server: Server;
  stop(): Promise<void>;
}

/** Composes the desk from its configuration and stores, and starts its HTTP server. */
export async function startDesk(
  config: DeskConfig,
  stores: { readonly hold: BlobStore; readonly kept: BlobStore },
): Promise<RunningDesk> {
  // A named look directory that can't be read stops the start before anything else runs.
  const pictures = await loadPictures(config.lookDir);
  const sounds = await loadSounds(pictures);
  const usedTokens = groveUsedTokens(stores.kept);
  const pageAnswers = grovePageAnswers(stores.kept);
  const tickets = createTicketBook({
    worldKey: config.worldKey,
    deskKey: config.deskKey,
    used: usedTokens,
  });
  const judgeAlias = decisionAlias({
    alias: MEDIA_WORDS_POLICY.modelAlias,
    model: config.judge.model,
    credential: "AI_GATEWAY_API_KEY",
    priceUsdPerMTok: config.judge.priceUsdPerMTok,
    maxCostMicrousd: MEDIA_WORDS_POLICY.maxCostMicrousd,
  });
  const gateway = createModelGateway({
    aliases: [],
    adapters: {},
    decisionAliases: [judgeAlias],
    decisionAdapters: {
      "vercel-ai-gateway": new AiSdkDecisionAdapter((reference) =>
        reference === "AI_GATEWAY_API_KEY" ? config.judge.apiKey : undefined,
      ),
    },
    // The desk's own budget is the limit; the gateway's only stops a call past one reservation.
    budget: new InMemoryModelBudget(() => Number.MAX_SAFE_INTEGER),
    accounting: {
      record() {
        throw new Error("The desk makes decision calls only");
      },
      recordDecision() {},
    },
  });
  const maker = await loadMaker(config);
  const desk = await createDesk({
    tickets,
    matcher: noKnownImageMatcher,
    classifier: rekognitionClassifier({
      region: config.aws.region,
      credentials: {
        accessKeyId: config.aws.accessKeyId,
        secretAccessKey: config.aws.secretAccessKey,
        ...(config.aws.sessionToken === undefined ? {} : { sessionToken: config.aws.sessionToken }),
      },
    }),
    describer: anthropicDescriber({
      apiKey: config.describe.apiKey,
      model: config.describe.model,
      inputMicrousdPerToken: config.describe.inputMicrousdPerToken,
      outputMicrousdPerToken: config.describe.outputMicrousdPerToken,
    }),
    transcriber: openaiTranscriber({
      apiKey: config.transcribe.apiKey,
      model: config.transcribe.model,
      billing: config.transcribe.billing,
    }),
    decider: gatewayJudge(
      gateway,
      { tenantId: config.worldId, worldId: config.worldId, actorId: "media-desk" },
      { maxCostMicrousd: MEDIA_WORDS_POLICY.maxCostMicrousd },
    ),
    keeper: groveKeeper(stores),
    ledger: groveLedger(stores.kept),
    pageAnswers,
    budgetMicrousd: config.budgetMicrousd,
    ...(maker === undefined ? {} : { maker }),
  });
  // Paintings only with making on; without it `/paintings` and `/strips` are not routes.
  const paintings =
    maker === undefined
      ? undefined
      : createPaintings({ desk, look: pictures.look, shelf: groveShelf(stores.kept) });
  const server = createDeskServer(desk, {
    ownerToken: config.ownerToken,
    pictures,
    ...(paintings === undefined ? {} : { paintings }),
    ...(sounds === undefined ? {} : { sounds }),
  });
  const tidy = setInterval(() => {
    void usedTokens.sweep(Date.now()).catch(() => undefined);
    void pageAnswers.sweep(Date.now()).catch(() => undefined);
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
  const hold = await openDeskStore(config.holdUri, { share: false }, config.storeKey);
  const kept = await openDeskStore(config.keepUri, { share: true }, config.storeKey);
  const running = await startDesk(config, { hold, kept });
  console.log(JSON.stringify({ event: "media-desk-started", port: config.port }));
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
