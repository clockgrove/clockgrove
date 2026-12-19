import { decodeProvisioningSource, type ProvisioningArtifact } from "@clockgrove/application";
import { z } from "@clockgrove/model-gateway";
import { parseWorldPackLimits } from "@clockgrove/world-pack-sdk";
import { seedProvisioningBirth } from "./provisioning-birth.js";

const packEnvelope = z.strictObject({ artifact: z.unknown(), source: z.unknown() });

export async function validateRerunPack(
  pack: unknown,
  worldId: string,
  limits: string | undefined,
) {
  const input = packEnvelope.safeParse(pack);
  if (!input.success) return { ok: false, refusal: { code: "MALFORMED_INPUT" } } as const;
  let source: unknown;
  try {
    source = decodeProvisioningSource(input.data.source);
  } catch {
    return { ok: false, refusal: { code: "MALFORMED_SOURCE" } } as const;
  }
  // Genesis checks every artifact field against the build before materializing any birth data.
  const seeded = await seedProvisioningBirth(
    input.data.artifact as ProvisioningArtifact,
    source,
    limits === undefined ? undefined : parseWorldPackLimits(limits),
  );
  if (!seeded.ok) return seeded;
  if (seeded.birth.world.worldId !== worldId)
    return { ok: false, refusal: { code: "PACK_ID_MISMATCH" } } as const;
  if (seeded.birth.spaces.length === 0)
    return { ok: false, refusal: { code: "NO_SPACES" } } as const;
  return seeded;
}
