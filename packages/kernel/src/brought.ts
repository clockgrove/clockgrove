/**
 * The archetypes of a thing a player brought into the world, a photo or a recording the media desk
 * passed. The engine, not the pack, owns them: a brought thing exists in any world whose bringing
 * rules allow it, and can be carried anywhere the world's mobility rules allow.
 */
export const BROUGHT_ARCHETYPES = {
  photo: "clockgrove.brought-photo@1",
  sound: "clockgrove.brought-sound@1",
} as const;

export function isBroughtArchetype(archetypeId: string): boolean {
  return archetypeId === BROUGHT_ARCHETYPES.photo || archetypeId === BROUGHT_ARCHETYPES.sound;
}
