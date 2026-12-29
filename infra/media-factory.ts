import { posix } from "node:path";
import { z } from "zod";

const amount = z.number().int().positive();
const model = z.string().trim().min(1);
const route = z.strictObject({ model, maxMicrousd: amount });
// Mirror MIN_READER_MICROUSD in the factory for both world and desk deployments.
const minReaderMicrousd = 25_745;
const readerMessage = `reader.maxMicrousd must be at least ${minReaderMicrousd} for each painting read`;
export function readerBudget(reader: { model?: string | undefined; maxMicrousd: number }) {
  const model = reader.model?.trim() ?? "google/gemini-3-flash";
  return !["google/gemini-3-flash", "google/gemini-3-flash-preview"].includes(model) ||
    reader.maxMicrousd >= minReaderMicrousd;
}
// Mirror MIN_PAINTER_MICROUSD in the factory.
const painterMessage = "painter.maxMicrousd must be at least 77000. 300000 covers every reference";
const painterBudget = (painter: { model: string; maxMicrousd: number }) =>
  painter.model !== "openai/gpt-image-2.6-sunburst" || painter.maxMicrousd >= 77_000;
export const readerBudgetError = { path: ["maxMicrousd"], message: readerMessage };

const making = z
  .strictObject({
    painter: route.refine(painterBudget, { path: ["maxMicrousd"], message: painterMessage }),
    sound: route,
    reader: route.partial({ model: true }).refine(readerBudget, readerBudgetError),
    speech: z.strictObject({ maxMicrousd: amount }).optional(),
    // The factory's MIN_CHECK_MICROUSD for a 30 second line.
    check: z.strictObject({ maxMicrousd: amount.min(544) }).optional(),
  })
  .refine((m) => !!m.speech === !!m.check, "supply speech and check together")
  .refine(
    (m) => m.painter.model !== (m.reader.model ?? "google/gemini-3-flash"),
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
    for (const [name, file] of Object.entries(set ?? {})) {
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
          message: `Missing or invalid sound file: ${file}`,
        });
      }
    }
  });

export const deployedFactory = factorySettings.safeExtend({
  maxInstances: z.number().int().positive(),
});

export function localFactory(raw: string | undefined, key: string | undefined) {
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
    }
    for (const message of [painterMessage, readerMessage])
      if (error instanceof z.ZodError && error.issues.some((issue) => issue.message === message))
        throw new Error(`WORLD_MEDIA ${message}`);
    throw new Error("WORLD_MEDIA must contain valid world media settings");
  }
  if (settings.paid && !key?.trim())
    throw new Error("Paid WORLD_MEDIA needs VERCEL_AI_GATEWAY_API_KEY");
  const { look, set, files, paid } = settings;
  return {
    ...(look && { look }),
    ...(set && { set }),
    ...(files && { files }),
    ...(paid && { paid }),
  };
}
