import { definePlayTool, refuse } from "./play.js";
import { text } from "./schema.js";
import { MADE, withMade } from "./shared-play.js";

const count = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;

definePlayTool({
  name: "play_hear",
  description:
    "Hear what a character remembers hearing, as a clip with its transcript. When someone they talked with (play_act `talk`) gave a source with `hear`, pass its sessionId, sequence and source. After a game whose ending released what really happened, pass its gameId, the id of a character of its `knowledge` as personId, and the time from and until in simulation milliseconds. Pass presents for the sound. The transcript comes also without sound or when the budget is spent. If the clip is still being made, ask again.",
  properties: {
    token: text,
    sessionId: text,
    sequence: count,
    source: count,
    gameId: text,
    personId: text,
    from: count,
    until: count,
  },
  optional: ["sessionId", "sequence", "source", "gameId", "personId", "from", "until"],
  readOnly: true,
  makes: true,
  async run(shared, args: Record<string, unknown>, { presents }) {
    const { token, sessionId, sequence, source, gameId, personId, from, until } = args;
    const told = [sessionId, sequence, source];
    const released = [gameId, personId, from, until];
    const whole = (fields: unknown[]) => fields.every((field) => field !== undefined);
    const none = (fields: unknown[]) => fields.every((field) => field === undefined);
    if (!(whole(told) && none(released)) && !(whole(released) && none(told)))
      throw refuse("Pass sessionId, sequence and source, or gameId, personId, from and until.");
    const heard = await withMade(
      shared,
      String(token),
      {},
      {
        ...(gameId === undefined
          ? { turnMedia: "memory", sessionId, sequence, source }
          : { turnMedia: "review", gameId, actor: personId, from, until }),
        ...(presents !== undefined && { presents }),
      },
    );
    return heard[MADE].length ? heard : { reason: "The world has released no such sound." };
  },
});
