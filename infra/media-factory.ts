import { createHash } from "node:crypto";
import { posix } from "node:path";
import { z } from "zod";

const amount = z.number().int().positive();
const model = z.string().trim().min(1);
const route = z.strictObject({ model, maxMicrousd: amount });
// Mirror MIN_READER_MICROUSD in the factory.
const minReaderMicrousd = 25_825;
const readerMessage = `reader.maxMicrousd must be at least ${minReaderMicrousd} for each painting read`;
export function readerBudget(reader: { model?: string | undefined; maxMicrousd: number }) {
  const model = reader.model?.trim() ?? "google/gemini-3-flash";
  return !["google/gemini-3-flash", "google/gemini-3-flash-preview"].includes(model) ||
    reader.maxMicrousd >= minReaderMicrousd;
}
// Assetgrove Make 1.8.8, Vercel image routes. Keep diagnostics independent of user input.
export const painterOptions = z.strictObject({
  quality: z.enum(["low", "medium", "high", "xhigh", "max", "auto"]).optional(),
  complexity: z.enum(["low", "medium", "high"]).optional(),
});
export type PainterOptions = z.infer<typeof painterOptions>;
export const MIN_PAINTER_MICROUSD = 77_000;
const openAIImage = /^(?:openai\/)?gpt-image-2\.[56]-(?:flare|sunburst)$/;
// Assetgrove Make 1.8.8 prices a 1024-square output at 30 µUSD/token.
// Keep the guide's full-reference headroom for qualities above high (2000 tokens).
const premiumMinimum = (tokens: number) => 300_000 + (tokens - 2000) * 30;
export const painterRoute = route.extend(painterOptions.shape)
  .superRefine(({ model, quality, maxMicrousd }, ctx) => {
    if (!openAIImage.test(model)) return;
    const premium = quality === "xhigh" || quality === "max" || quality === "auto";
    if (!premium && model !== "openai/gpt-image-2.6-sunburst") return;
    const minimum = premium ? premiumMinimum(quality === "xhigh" ? 3500 : 8000) : MIN_PAINTER_MICROUSD;
    if (maxMicrousd < minimum)
      ctx.addIssue({
        code: "custom",
        path: ["maxMicrousd"],
        message: `painter.maxMicrousd must be at least ${minimum} for quality ${quality ?? "high"}`,
      });
  })
  .refine(({ model, quality }) => quality === undefined || openAIImage.test(model), {
    path: ["quality"], message: "painter.quality requires GPT Image 2.5 or 2.6 (flare or sunburst)",
  })
  .refine(({ model, complexity }) => complexity === undefined || /^(?:openai\/)?gpt-image-2\.6-(?:flare|sunburst)$/.test(model), {
    path: ["complexity"], message: "painter.complexity requires GPT Image 2.6 (flare or sunburst)",
  });

export function painterDiagnostic(error: z.ZodError) {
  for (const issue of error.issues) {
    const field = issue.path.at(-1);
    if (field === "quality" || field === "complexity")
      return issue.code === "custom"
        ? issue.message
        : `painter.${field} must be one of ${painterOptions.shape[field].unwrap().options.join(", ")}`;
    if (issue.code === "custom" && issue.message.startsWith("painter.maxMicrousd")) return issue.message;
  }
  return undefined;
}
export const readerBudgetError = { path: ["maxMicrousd"], message: readerMessage };

const making = z
  .strictObject({
    painter: painterRoute.optional(),
    sound: route,
    reader: route.partial({ model: true }).refine(readerBudget, readerBudgetError).optional(),
    speech: z.strictObject({ maxMicrousd: amount }).optional(),
    // The factory's MIN_CHECK_MICROUSD for a 30 second line.
    check: z.strictObject({ maxMicrousd: amount.min(20000) }).optional(),
  })
  .refine((m) => !!m.speech === !!m.check, "supply speech and check together")
  .refine(
    (m) => !!m.painter === !!m.reader, "supply painter and reader together")
  .refine(
    (m) => !m.painter || m.painter.model !== (m.reader?.model ?? "google/gemini-3-flash"),
    "choose a reader different from the painter",
  );

export const factorySettings = z
  .strictObject({
    look: z.record(z.string(), z.unknown()).optional(),
    set: z.record(z.string(), z.string().min(1)).optional(),
    files: z.record(z.string(), z.base64()).optional(),
    paid: z.strictObject({ allowanceMicrousd: amount, limitMicrousd: amount, making }).optional(),
  })
  .superRefine(({ set, files }, ctx) => {
    for (const [index, [name, file]] of Object.entries(set ?? {}).entries()) {
      const path = posix.normalize(file);
      if (
        !file.trim() ||
        posix.isAbsolute(path) ||
        path === ".." ||
        path.startsWith("../") ||
        typeof files?.[path] !== "string" ||
        !files[path]
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["set", name],
          message: `set.json entry[${index}]: cannot read sound file ${JSON.stringify(file)}`,
        });
      }
    }
  });

export const deployedFactory = factorySettings.safeExtend({
  maxInstances: z.number().int().positive(),
});

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const byKey = ([a]: [string, unknown], [b]: [string, unknown]) => (a < b ? -1 : 1);

const name = z.string().trim().min(1).max(256);
const point = z.tuple([z.int(), z.int()]);
export const closeUp = z.object({
  frame: point,
  spots: z.record(z.string(), point),
});
const backdrop = z.string().regex(/^place(?:[:@].+|\.(?:daylight|illuminated|dark))$/);
// WCAG relative luminance of opaque sRGB colours.
function luminance(hex: string) {
  const channel = (offset: number) => {
    const c = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

const colour = z.string().regex(/^#[0-9a-f]{6}$/i);
const captionColours = z.strictObject({ ground: colour, ink: colour }).superRefine(({ground, ink}, ctx) => {
  const a = luminance(ground);
  const b = luminance(ink);
  if ((Math.max(a,b) + 0.05) / (Math.min(a,b) + 0.05) < 4.5)
    ctx.addIssue({code:"custom", message: `caption ground ${ground} and ink ${ink} need at least 4.5:1 contrast`});
});

export const pictureRules = z.object({
  backdropLettering: z.record(
    backdrop,
    // Same limit as a painted name in painting-fit.
    z.array(name.max(64)).min(1),
  ).optional(),
  /** The colour of the light a backdrop throws on the people and things in it. */
  backdropLight: z.record(backdrop, z.string().regex(/^#[0-9a-f]{6}$/)).optional(),
  captionColours: captionColours.optional(),
  captions: z.boolean().optional(),
  facts: z.array(name).default([]),
  families: z.record(name, name.regex(/^[^@]+$/)).optional(),
  spots: z.record(name, z.tuple([z.int(), z.int()])).optional(),
});

export function picturePieces(keys: Iterable<string>, look?: object) {
  const thingIds: string[] = [];
  const namedPieces: string[] = [];
  for (const key of keys) {
    if (key.startsWith("thing:") && !key.includes("@")) thingIds.push(key.slice("thing:".length));
    else if (/^(place|person|family):/.test(key) || key.includes("@")) namedPieces.push(key);
  }
  const rules = look && pictureRules.parse(look);
  return {
    thingIds,
    ...(namedPieces.length && { namedPieces }),
    ...(rules && { facts: rules.facts }),
    ...(rules?.families && { families: rules.families }),
    ...(rules?.backdropLettering && { backdropLettering: rules.backdropLettering }),
    ...(rules?.spots && { spots: rules.spots }),
  };
}

/** Identify the picture inputs before deployment strips the look and files from world settings. */
export function pictureSettings(look?: Record<string, unknown>, files?: Record<string, string>) {
  if (!look) return { pictureLookDigest: pictureDigest(undefined, []), ...picturePieces([]) };
  const paths = z.record(z.string(), z.string()).parse(look.pieces);
  const keys = Object.keys(paths).sort();
  const pieces = keys.map((key) => {
    const path = posix.normalize(paths[key]!);
    const data = files?.[path];
    if (typeof data !== "string") throw new Error(`Missing picture file: ${path}`);
    return [key, sha256(Buffer.from(data, "base64"))];
  });
  // The worker plans the same references and text as the factory even when assets are remote.
  const geometry = z.object({
    style: z.string(),
    size: point,
    token: point,
    kind: z.string(),
    cell: z.int().optional(),
    slots: z.object({ you: point, things: z.array(point), people: z.array(point) }),
    places: z.record(z.string(), z.object({ sign: z.string(), at: point.optional(), brief: z.string().optional() })),
  }).parse(look);
  return {
    pictureLookDigest: pictureDigest(look, pieces),
    ...picturePieces(keys, look),
    paintingLayout: { keys, ...geometry },
  };
}

/** Raw settings and the factory's resolved look must identify the same painting inputs. */
export function pictureDigest(look: object | undefined, pieces: readonly (readonly string[])[]) {
  if (!look) return sha256("null");
  const { style, kind, size, cell, tile, token, sign, places, slots } = look as Record<string, unknown>;
  const picture = JSON.stringify(
    {
      style,
      // Stable digest identifiers for the original light tile and burning token.
      // Selecting a variant, spot or caption is already part of scene identity.
      pieces: pieces.map(([key, hash]): [string, unknown] => {
        if (key === "place.illuminated") return ["place.lantern", hash];
        if (key === "thing@lit=lit") return ["thing.lit", hash];
        return [key!, hash];
      }).sort(byKey),
      kind, size, cell, tile, token, sign,
      places: places instanceof Map ? Object.fromEntries(places) : places,
      slots,
    },
    (_, value: unknown) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(byKey))
        : value,
  );
  return sha256(picture);
}

type LocalAssets = { look?: unknown; set?: unknown; files?: unknown };

// Only checkout callers resolve source modules. The installed launcher uses its pinned command.
export async function validateLocalAssets(input: LocalAssets) {
  const modulePath = "../apps/media-factory/src/assets.ts";
  const { validateAssets }: { validateAssets(input: LocalAssets): Promise<void> } = await import(modulePath);
  await validateAssets(input);
}

export async function localFactory(
  raw: string | undefined,
  key: string | undefined,
  validate = validateLocalAssets,
) {
  if (!raw) return undefined;
  let settings;
  try {
    settings = factorySettings.parse(JSON.parse(raw));
  } catch (error) {
    if (error instanceof z.ZodError) {
      const missing = error.issues.find(
        (issue) => issue.path[0] === "set" && issue.code === "custom",
      );
      if (missing) throw new Error(missing.message);
      const diagnostic = painterDiagnostic(error);
      if (diagnostic) throw new Error(`WORLD_MEDIA ${diagnostic}`);
    }
    if (error instanceof z.ZodError && error.issues.some((issue) => issue.message === readerMessage))
      throw new Error(`WORLD_MEDIA ${readerMessage}`);
    throw new Error("WORLD_MEDIA must contain valid world media settings");
  }
  if (settings.paid && !key?.trim())
    throw new Error("Paid WORLD_MEDIA needs VERCEL_AI_GATEWAY_API_KEY");
  const { look, set, files, paid } = settings;
  if (look || set) await validate({ look, set, files });
  return {
    ...pictureSettings(look, files),
    ...(look && { look }),
    ...(set && { set }),
    ...(files && { files }),
    ...(paid && { paid }),
  };
}
