import {
  chosenName,
  definePlayTool,
  type Entering,
  inPlay,
  playerName,
  programProperties,
  refuse,
  tokenOf,
} from "./play.js";
import { sharedRun } from "./played-acts.js";
import { playerWorlds } from "./private-world.js";
import { text } from "./schema.js";
import { join } from "./shared-join.js";

definePlayTool<
  Entering & { invitation?: string; worldId?: string; worldName?: string; allowSkip?: boolean }
>({
  name: "play_join",
  commands: ["visitor.join"],
  description:
    "Join a world: by worldName from play_worlds, by an invitation someone passed on, by the worldId of one anyone may enter or the player is in already, or, with neither, the world at this address, which its other visitors share. Returns token (pass it to every later call), howTo, the first look, and `perceived`, quoted `speech` and ordered `items` with their eventIds. With a token from before, the player comes back as the same visitor and gets what they perceived since their last call. An invitation only to watch answers as `watch`: the player may look and wait there, and do nothing else. `outcome` is there only when their return waits for an act they gave before. A refusal after they were admitted carries their token: pass it back to try again as the same visitor. allowSkip says whether, where time moves with play, the others may skip ahead without this player: ask the player before passing it (`skipQuestion` is the question). Left out, it gives no new permission.",
  properties: {
    name: playerName,
    token: text,
    invitation: text,
    worldId: text,
    worldName: text,
    allowSkip: { type: "boolean" },
  },
  optional: ["name", "token", "invitation", "worldId", "worldName", "allowSkip"],
  programProperties,
  run: async (shared, { guest, token, worldName, ...way }, context) => {
    if (way.invitation !== undefined && way.worldId !== undefined)
      throw refuse("Pass an invitation or a worldId, not both.");
    const resumed = await tokenOf({ guest, token } as Entering, context);
    if (worldName !== undefined) {
      if (!resumed || way.invitation !== undefined || way.worldId !== undefined)
        throw refuse("Use worldName with the same guest or token and no other destination.");
      const choices = (await playerWorlds(shared, resumed)).filter(
        (world) => world.name === worldName.trim().toLowerCase(),
      );
      if (choices.length !== 1)
        throw refuse(
          "Choose one world from play_worlds. For duplicate names use the listed worldId.",
        );
      way.worldId = String(choices[0]!.worldId);
    }
    if (way.invitation === undefined && way.worldId === undefined)
      return join(shared, resumed, way.allowSkip, chosenName(way.name).name);
    const entered = await sharedRun("enter_world")(
      shared,
      { ...way, ...chosenName(way.name), token: resumed },
      context,
    );
    const { skipQuestion } = entered;
    return typeof skipQuestion === "string"
      ? { ...entered, skipQuestion: inPlay(skipQuestion) }
      : entered;
  },
});
