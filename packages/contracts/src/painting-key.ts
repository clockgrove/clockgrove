import type { PaintingScene } from "./painting.js";

// Bump whenever the painting request or its acceptance rules change.
export const PAINTING_RECIPE = 7;

export async function paintingKey(
  scene: PaintingScene,
  pictureLookDigest: string,
  painterModel: string,
  recipe: number = PAINTING_RECIPE,
  owner?: { worldId: string; holder: string },
) {
  const bytes = new TextEncoder().encode(
    JSON.stringify([
      "painting",
      recipe,
      pictureLookDigest,
      painterModel,
      scene,
      ...(owner ? [owner.worldId, owner.holder] : []),
    ]),
  );
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
