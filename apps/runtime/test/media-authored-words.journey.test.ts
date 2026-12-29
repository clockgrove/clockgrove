// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 5
// test-claim: A pack that carries its author's files plays as one with none where no file can be shown: with no desk, with
//  media off, or in an app that shows only text, a player gets all the words, and the asset id where they may play it.
// Issue 2227. The world's private games in process, from a built pack; no desk's address is ever asked.
import type { PrivateGameDefinition } from "@clockgrove/simulator";
import { expect, it, onTestFinished } from "vitest";
import { openPrivateGames } from "../local/private-games.js";
import { localWorldSource, privateGameDefinition } from "../local/world-pack.js";
import { playerMediaAccess } from "../src/player-media-intake.js";
import { privateGameDesk } from "../src/private-game-media.js";
import { authoredLighthouse, authorsFiles, PAINTED, temporary } from "./authored-pack.js";
import { standInDesk } from "./media-desk-stand-in.js";

it("gives all the words with no file, no desk, media off or a text-only app", async () => {
  const desk = await standInDesk(() => "");

  const definitionOf = async (files: Record<string, Uint8Array>) =>
    (await privateGameDefinition(await localWorldSource(await authoredLighthouse(files))))!
      .definition;
  const carrying = await definitionOf(await authorsFiles());
  const muted = { ...carrying.policy, guestMedia: [] };
  const off = { ...carrying, policy: muted } as PrivateGameDefinition;

  /** A player views the lamp; what `act` says, then `media/open` and `media/file` for their app. */
  const viewed = async (definition: PrivateGameDefinition, withDesk: boolean, presents: string) => {
    const { tenantId, worldId, timelineId } = definition.state;
    const games = openPrivateGames({
      scope: { tenantId, worldId, timelineId },
      spaces: definition.policy.spaceDefinitions.map((space) => space.id),
      definition,
      worldId,
      telemetry: {} as never,
      issuers: [],
      keys: {},
      directory: await temporary("authored-words"),
      now: Date.now,
      mediaDesk: withDesk
        ? privateGameDesk(
            desk.settings,
            playerMediaAccess(desk.settings, async () => {
              throw new Error("Authored files require no database");
            }),
          )
        : undefined,
    });
    onTestFinished(() => games.close());
    const { fetch: send } = games.bind(async () => undefined);
    const call = async (route: string, token: string | undefined, body: object) => {
      const response = await send(
        new Request(`https://local.example/v1/private-games${route}`, {
          method: "POST",
          ...(token && { headers: { authorization: `Bearer ${token}` } }),
          body: JSON.stringify(body),
        }),
      );
      return { status: response.status, body: JSON.parse(await response.text()) };
    };
    const { token, answer } = (await call("", undefined, {})).body;
    const id = `/${answer.gameId}`;
    const play = { kind: "play", objectId: "beacon.lamp" };
    const { media } = (await call(`${id}/act`, token, play)).body;
    const asked = { version: 1, thing: "beacon.lamp", pass: media.pass, presents };
    const open = await call(`${id}/media/open`, token, asked);
    expect(open.status).toBe(200);
    const file = await call(`${id}/media/file`, token, asked);
    return { act: media, open: open.body, file: file.status };
  };

  const words = { kind: "picture", words: PAINTED };
  const playable = { ...words, assetId: "asset.moons" };
  const reason = expect.any(String);
  // The pack's file and a desk to give it: only here is there a file to ask for.
  expect((await viewed(carrying, true, "both")).open).toEqual({ ...playable, file: true });

  const without = await viewed(await definitionOf({}), true, "both");
  expect(without.open).toEqual(playable);
  const deskless = await viewed(carrying, false, "both");
  expect(deskless.open).toEqual(playable);
  const textOnly = await viewed(carrying, true, "text");
  expect(textOnly.open).toEqual({ ...words, reason });
  const mediaOff = await viewed(off, true, "both");
  expect(mediaOff.open).toEqual({ ...words, reason });

  for (const { act, file } of [without, deskless, textOnly, mediaOff]) {
    expect(act.words).toBe(PAINTED);
    expect(file).toBeGreaterThanOrEqual(400);
  }
  for (const { act } of [without, deskless, textOnly]) expect(act.assetId).toBe("asset.moons");
  expect(mediaOff.act).not.toHaveProperty("assetId");
  expect(desk.asked).toEqual([]);
}, 60_000);
