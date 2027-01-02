import {
  type PainterOptions,
  painterDiagnostic,
  painterRoute,
} from "../../../infra/media-factory.js";
import { DEFAULT_READER } from "./ports.js";

interface MakingRoute {
  readonly model: string;
  readonly maxCostMicrousd: number;
}
export interface MakingConfig {
  readonly painter?: MakingRoute & PainterOptions;
  readonly sound: MakingRoute;
  readonly reader?: MakingRoute;
  /** The radio play's speech and line check: the most per line, both or neither. */
  readonly speech?: { readonly maxCostMicrousd: number };
  readonly check?: { readonly maxCostMicrousd: number };
}

export class ConfigError extends Error {
  readonly #diagnostic: string;

  constructor(message: string, diagnostic = message) {
    super(message);
    this.#diagnostic = diagnostic;
  }

  /** Only schema fields and fixed reasons may reach stderr. */
  get diagnostic() {
    return this.#diagnostic;
  }
}

// #3228 rounds up the January 2027 reservation for 300 three-byte characters and 30 seconds.
export const MIN_CHECK_MICROUSD = 20_000;

// Assetgrove readPicture uses the same Gemini forecast for the fact board and the painting.
// UTF-8 prompt bytes (including its JSON instruction), one image and READ_TOKENS.
export const MIN_READER_MICROUSD = Math.ceil((1378 + 1120) * 0.5 + 8192 * 3);

export { MIN_PAINTER_MICROUSD } from "../../../infra/media-factory.js";

function readPainter(value: unknown, setting: string) {
  const parsed = painterRoute.safeParse(value);
  if (!parsed.success)
    throw new ConfigError(
      `${setting} ${painterDiagnostic(parsed.error) ?? "painter requires a model and a whole positive maxMicrousd with only optional quality and complexity"}`,
    );
  const { maxMicrousd, ...route } = parsed.data;
  return { ...route, maxCostMicrousd: maxMicrousd };
}

export function json(text: string, name: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ConfigError(`${name} is not JSON`);
  }
}

export function price(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    throw new ConfigError(`${name} is a price of zero or more`);
  return value;
}

export function exactKeys(
  value: unknown,
  keys: readonly string[],
  name: string,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new ConfigError(`${name} is a JSON object`);
  const present = Object.keys(value);
  if (present.length !== keys.length || present.some((key) => !keys.includes(key)))
    throw new ConfigError(`${name} has exactly ${keys.join(", ")}`);
  return value as Record<string, unknown>;
}

export function transcriptionModel(value: unknown): "deepgram/nova-3" {
  if (value !== "deepgram/nova-3")
    throw new ConfigError("The offered transcription model is deepgram/nova-3");
  return value;
}

export interface TranscriptionBilling {
  readonly kind: "duration";
  readonly microusdPerMinute: number;
}

export function billing(text: string, name = "transcribe.billing"): TranscriptionBilling {
  const { kind, microusdPerMinute } = exactKeys(
    json(text, name),
    ["kind", "microusdPerMinute"],
    name,
  );
  if (kind !== "duration") throw new ConfigError(`${name} requires duration billing`);
  return { kind, microusdPerMinute: price(microusdPerMinute, `${name}.microusdPerMinute`) };
}

function makingRoute(
  setting: string,
  value: unknown,
  part: string,
  defaultModel?: string,
): MakingRoute {
  const name = `${setting} ${part}`;
  const named =
    defaultModel === undefined ||
    (typeof value === "object" && value !== null && Object.hasOwn(value, "model"));
  const route = exactKeys(value, named ? ["model", "maxMicrousd"] : ["maxMicrousd"], name);
  const chosen = named ? route.model : defaultModel;
  if (typeof chosen !== "string" || chosen.trim() === "")
    throw new ConfigError(`${name} names its model`);
  if (!Number.isSafeInteger(route.maxMicrousd) || (route.maxMicrousd as number) <= 0)
    throw new ConfigError(`${name} states maxMicrousd, a whole positive number of µUSD`);
  if (
    part === "reader" &&
    [DEFAULT_READER, `${DEFAULT_READER}-preview`].includes(chosen.trim()) &&
    (route.maxMicrousd as number) < MIN_READER_MICROUSD
  )
    throw new ConfigError(
      `${name} states maxMicrousd of at least ${MIN_READER_MICROUSD} for each of qualification and the painting check`,
    );
  return { model: chosen, maxCostMicrousd: route.maxMicrousd as number };
}

/** Reads `making`; the reader defaults to `DEFAULT_READER` and is never the painter. */
export function readMaking(text: string, setting = "making"): MakingConfig {
  const given = json(text, setting);
  const speaks = typeof given === "object" && given !== null && Object.hasOwn(given, "speech");
  const paints = typeof given === "object" && given !== null && Object.hasOwn(given, "painter");
  const parts = exactKeys(
    given,
    [
      ...(paints ? ["painter", "sound", "reader"] : ["sound"]),
      ...(speaks ? ["speech", "check"] : []),
    ],
    setting,
  );
  // The look file's voices name the speech model, so a route here states only its most per line.
  const perLine = (value: unknown, part: string) => {
    const { maxMicrousd } = exactKeys(value, ["maxMicrousd"], `${setting} ${part}`);
    if (!Number.isSafeInteger(maxMicrousd) || (maxMicrousd as number) <= 0)
      throw new ConfigError(
        `${setting} ${part} states maxMicrousd, a whole positive number of µUSD`,
      );
    if (part === "check" && (maxMicrousd as number) < MIN_CHECK_MICROUSD)
      throw new ConfigError(
        `${setting} check states maxMicrousd of at least ${MIN_CHECK_MICROUSD} to cover Assetgrove's check of a 30-second line`,
      );
    return { maxCostMicrousd: maxMicrousd as number };
  };
  const config = {
    ...(paints && {
      painter: readPainter(parts.painter, setting),
      reader: makingRoute(setting, parts.reader, "reader", DEFAULT_READER),
    }),
    sound: makingRoute(setting, parts.sound, "sound"),
    ...(parts.speech === undefined
      ? {}
      : { speech: perLine(parts.speech, "speech"), check: perLine(parts.check, "check") }),
  };
  if (config.painter && config.reader?.model === config.painter.model)
    throw new ConfigError(`${setting} reader must be a different model from the painter`);
  return config;
}

export function required(key: string) {
  const value = process.env[key]?.trim();
  if (!value) throw new ConfigError(key);
  return value;
}
