// package-export: *

import { z } from "zod";
import type { WorldEvent, WorldState } from "./world.js";

const name = z.string().min(1);
const track = z.strictObject({
  spaceId: name,
  direction: z.enum(["from", "toward"]),
  exit: name.optional(),
  size: z.enum(["small", "medium", "large"]),
  covered: z.literal(true).optional(),
});
export type Track = z.infer<typeof track>;
const distinct = (items: readonly Track[]) =>
  new Set(items.map((item) => item.spaceId)).size === items.length;

// A walk can mark either end of one passage.
export const walkTracks = z.array(track).min(1).max(2).refine(distinct);
export const footprints = z
  .array(track.extend({ at: z.bigint().nonnegative() }).readonly())
  .refine(distinct)
  .readonly();

// Keep a trail through a day's investigation. Age is read against world time, even after sleep.
export function freshPrints(state: WorldState) {
  return state.footprints?.filter((print) => state.simulationTime - print.at < 86_400_000n) ?? [];
}

/** The latest crossing obscures the previous trail at each end. */
export function leaveTracks(state: WorldState, tracks: readonly Track[] | undefined): WorldState {
  if (!tracks) return state;
  return {
    ...state,
    footprints: [
      ...freshPrints(state).filter(
        (print) => !tracks.some((track) => track.spaceId === print.spaceId),
      ),
      ...tracks.map((track) => ({ ...track, at: state.simulationTime })),
    ],
  };
}

export function footprintsAfter(state: WorldState, event: WorldEvent): WorldState {
  if (event.type === "social.promise-kept") return leaveTracks(state, event.tracks);
  if (
    event.type === "character.arrived" ||
    event.type === "order.moved" ||
    event.type === "place.departed" ||
    event.type === "place.arrived"
  )
    return leaveTracks(state, event.payload.tracks);
  if (
    !state.footprints ||
    (event.type !== "weather.changed" && event.type !== "weather.transitioned") ||
    event.payload.rainIntensity === 0
  )
    return state;
  const { footprints: _, ...rest } = state;
  const sheltered = freshPrints(state).filter((print) => print.covered);
  return sheltered.length ? { ...rest, footprints: sheltered } : rest;
}
