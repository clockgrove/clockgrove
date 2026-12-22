import { z } from "@clockgrove/model-gateway";

// Same page limit as the owner game list.
export const GAME_EVENT_PAGE = 100;

const position = z.strictObject({ sequence: z.int().nonnegative(), at: z.int() });
const id = z.string().min(1).max(1024);
const scope = z.strictObject({ tenantId: id, worldId: id, timelineId: id, spaceId: id });
export const gameEventPayload = scope.extend({ gameId: z.uuid() });

export const gameEventQuery = z
  .strictObject({
    type: z.enum(["game.started", "game.won", "game.idle"]),
    idleSeconds: z.int().positive().nullable(),
    after: position.nullable(),
  })
  .refine(({ type, idleSeconds }) => (type === "game.idle") === (idleSeconds !== null));
export type GameEventQuery = z.infer<typeof gameEventQuery>;

export const gameEventPage = z.strictObject({
  scope,
  next: position,
  events: z.array(position.extend({ gameId: z.uuid() })).max(GAME_EVENT_PAGE),
});
