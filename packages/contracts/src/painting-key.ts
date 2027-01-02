import type { PaintingScene } from "./painting.js";

// Bump whenever the painting request or its acceptance rules change.
export const PAINTING_RECIPE = 8;

/** Only rendering inputs belong in the identity. Keep the original model string for defaults. */
export function painterIdentity({
  model,
  quality,
  complexity,
}: {
  model: string;
  quality?: string | undefined;
  complexity?: string | undefined;
}) {
  return quality === undefined && complexity === undefined ? model : { model, quality, complexity };
}
export type PainterIdentity = ReturnType<typeof painterIdentity>;

export async function paintingKey(
  scene: PaintingScene,
  pictureLookDigest: string,
  painter: PainterIdentity,
  recipe: number = PAINTING_RECIPE,
  owner?: { worldId: string; holder: string },
) {
  const bytes = new TextEncoder().encode(
    JSON.stringify([
      "painting",
      recipe,
      pictureLookDigest,
      typeof painter === "string" ? painter : painterIdentity(painter),
      scene,
      ...(owner ? [owner.worldId, owner.holder] : []),
    ]),
  );
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
