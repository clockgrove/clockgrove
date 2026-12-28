import { z } from "zod";

const amount = z.number().int().positive();
const model = z.string().trim().min(1);
const route = z.strictObject({ model, maxMicrousd: amount });
const making = z
  .strictObject({
    painter: route,
    sound: route,
    reader: route.partial({ model: true }),
    speech: z.strictObject({ maxMicrousd: amount }).optional(),
    // The factory's MIN_CHECK_MICROUSD for a 30 second line.
    check: z.strictObject({ maxMicrousd: amount.min(544) }).optional(),
  })
  .refine((m) => !!m.speech === !!m.check, "supply speech and check together")
  .refine(
    (m) => m.painter.model !== (m.reader.model ?? "google/gemini-3-flash"),
    "choose a reader different from the painter",
  );

export const factorySettings = z.strictObject({
  look: z.record(z.string(), z.unknown()).optional(),
  files: z.record(z.string(), z.base64()).optional(),
  paid: z.strictObject({ allowanceMicrousd: amount, limitMicrousd: amount, making }).optional(),
});

export const deployedFactory = factorySettings.extend({
  maxInstances: z.number().int().positive(),
});

export function localFactory(raw: string | undefined, key: string | undefined) {
  if (!raw) return undefined;
  let settings;
  try {
    settings = factorySettings.parse(JSON.parse(raw));
  } catch {
    throw new Error("WORLD_MEDIA must contain valid world media settings");
  }
  if (settings.paid && !key?.trim())
    throw new Error("Paid WORLD_MEDIA needs VERCEL_AI_GATEWAY_API_KEY");
  const { look, files, paid } = settings;
  return { ...(look && { look }), ...(files && { files }), ...(paid && { paid }) };
}
