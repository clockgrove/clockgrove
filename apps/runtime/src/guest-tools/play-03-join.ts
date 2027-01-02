import {
  chosenName,
  definePlayTool,
  playerName,
  programProperties,
  refuse,
  tokenOf,
} from "./play.js";
import { inWorld, playerHome, playerWorlds } from "./player-worlds.js";
import { enterWorld } from "./private-world.js";
import { FILE_WORDS, type Fields, message, text, ticket } from "./schema.js";
import { join } from "./shared-join.js";
import { sharedScope } from "./shared-play.js";

const sharedIntroduction =
  "To keep a guest’s person in this shared world, sign in and call use_pass with their pass before joining as someone new. Join a world: by worldName from play_worlds, by an invitation someone passed on, by the worldId of one anyone may enter or the player is in already, or, with neither, the world at this address, which its other visitors share. ";

definePlayTool({
  discover(_features, description, properties, guestEntry) {
    if (guestEntry === "private") {
      const invitation =
        "Use only with an invitation or to return to the player's own world by worldName from play_worlds, worldId or token. For a new game call play_start first. ";
      return { description: description.replace(sharedIntroduction, invitation), properties };
    }
    return {
      description: guestEntry
        ? "Call this first to enter the shared world. " + description
        : description,
      properties,
    };
  },
  name: "play_join",
  commands: ["visitor.join"],
  description:
    sharedIntroduction +
    "Introduce the world by its title. Mention a private world's three-word worldName only when the player wants to save it or find it again. Returns token (pass it to every later call), howTo, the first look, and `perceived`, quoted `speech` and ordered `items` with their eventIds. With a token from before, the player comes back as the same visitor and gets what they perceived since their last call, with `away.lines` on what happened to their own things, plots and people since they last did anything. An invitation only to watch answers as `watch`: the player may look and wait there, and do nothing else. `outcome` is there only when their return waits for an act they gave before. A refusal after they were admitted carries their token: pass it back to try again as the same visitor. allowSkip says whether, where time moves with play, the others may skip ahead without this player: ask the player before passing it (`skipQuestion` is the question). Left out, it gives no new permission." +
    FILE_WORDS,
  properties: {
    name: playerName,
    token: text,
    invitation: text,
    worldId: text,
    worldName: text,
    allowSkip: { type: "boolean" },
    ticket,
  },
  optional: ["name", "token", "invitation", "worldId", "worldName", "allowSkip", "ticket"],
  programProperties,
  run: async (shared, { guest, token, worldName, ...way }, context) => {
    if (way.invitation !== undefined && way.worldId !== undefined)
      throw refuse("Pass an invitation or a worldId, not both.");
    const resumed = await tokenOf(token, guest, context);
    let selected: Fields | undefined;
    if (
      worldName !== undefined &&
      (!resumed || way.invitation !== undefined || way.worldId !== undefined)
    )
      throw refuse("Use worldName with the same guest or token and no other destination.");
    if (resumed && (worldName !== undefined || way.worldId !== undefined)) {
      const town = await playerHome(context);
      // An unlisted private ID may still admit a new player. Only names and the
      // town ID require a listing before admission.
      const priorOnly = worldName === undefined && way.worldId !== town.worldId;
      const choices = (await playerWorlds(context, resumed, town, priorOnly)).filter((world) =>
        worldName === undefined
          ? world.worldId === way.worldId
          : world.name === worldName.trim().toLowerCase(),
      );
      if (choices.length !== 1 && (worldName !== undefined || way.worldId === town.worldId))
        throw refuse(
          "Choose one world from play_worlds. For duplicate names use the listed worldId.",
        );
      selected = choices[0];
      if (selected) way.worldId = String(selected.worldId);
      if (selected && way.worldId === message(selected.home)?.worldId) {
        const world = sharedScope(selected);
        const bound = await inWorld(context, resumed, { world });
        return {
          world,
          worldName: selected.name,
          as: "play",
          ...(await join(
            shared,
            bound,
            way.allowSkip,
            chosenName(way.name).name,
            context.member,
            context.visit,
          )),
        };
      }
    }
    if (way.invitation === undefined && way.worldId === undefined)
      return join(
        shared,
        resumed,
        way.allowSkip,
        chosenName(way.name).name,
        context.member,
        context.visit,
      );
    return enterWorld(
      shared,
      { ...way, ...chosenName(way.name), ...(resumed !== undefined && { token: resumed }) },
      context,
      selected,
    );
  },
});
