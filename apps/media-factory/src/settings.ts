import type { TranscriptionBilling } from "./adapters/openai.js";
import { DEFAULT_READER } from "./ports.js";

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

// Assetgrove readPicture uses the same Gemini forecast for the fact board and the painting.
// 1,082 UTF-8 prompt bytes (including its JSON instruction), one image and READ_TOKENS.
export const MIN_READER_MICROUSD = Math.ceil((1082 + 1120) * 0.5 + 4096 * 3);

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

export function billing(
  text: string,
  name = "MEDIA_DESK_TRANSCRIBE_BILLING",
): TranscriptionBilling {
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

/** Reads `MEDIA_DESK_MAKING`; the reader defaults to `DEFAULT_READER` and is never the painter. */
export function readMaking(text: string, setting = "MEDIA_DESK_MAKING"): MakingConfig {
  const given = json(text, setting);
  const speaks = typeof given === "object" && given !== null && Object.hasOwn(given, "speech");
  const parts = exactKeys(
    given,
    ["painter", "sound", "reader", ...(speaks ? ["speech", "check"] : [])],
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
        `${setting} check states maxMicrousd of at least ${MIN_CHECK_MICROUSD}: Assetgrove's line check reserves that much for a 30-second line`,
      );
    return { maxCostMicrousd: maxMicrousd as number };
  };
  const config = {
    painter: makingRoute(setting, parts.painter, "painter"),
    sound: makingRoute(setting, parts.sound, "sound"),
    reader: makingRoute(setting, parts.reader, "reader", DEFAULT_READER),
    ...(parts.speech === undefined
      ? {}
      : { speech: perLine(parts.speech, "speech"), check: perLine(parts.check, "check") }),
  };
  if (config.reader.model === config.painter.model)
    throw new ConfigError(`${setting} reader must be a different model from the painter`);
  return config;
}

export function required(key: string) {
  const value = process.env[key]?.trim();
  if (!value) throw new ConfigError(key);
  return value;
}
