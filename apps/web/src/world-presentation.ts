import { decodeWorldPresentations, type WorldPresentation } from "./scene-look.js";

declare const __WORLD_PRESENTATION__: unknown;
export const worldPresentations: readonly WorldPresentation[] =
  typeof __WORLD_PRESENTATION__ === "undefined"
    ? []
    : decodeWorldPresentations(__WORLD_PRESENTATION__);
