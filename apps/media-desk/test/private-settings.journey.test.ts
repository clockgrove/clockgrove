// test-tier: 0
// test-seconds: 1
// test-claim: Private players get media only for their own game and turns while shared guest admission stays closed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrivateGameClient } from "@clockgrove/client";
import { decodeJwt } from "jose";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  lighthouseSource,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
import { localWorldSource, privateGameDefinition } from "../../runtime/local/world-pack.js";
import { durableObjectGameSql, openGameStore } from "../../runtime/src/private-game-store.js";
import { openPrivateGames } from "../../runtime/src/private-games.js";
import { objectStorage } from "../../runtime/test/object-storage.js";
import { deskAndWorld } from "./allowed-world.js";
import { MediaDeskPictures } from "./media-pictures.js";

it("gives a private guest media only for their own turns without admitting shared guests", async () => {
  const directory = await mkdtemp(join(tmpdir(), "private-settings-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  await writePack(
    directory,
    await lighthouseSource((policy) => ({
      ...policy,
      game: { visitors: { maximum: 2 } },
      allowedMedia: ["picture", "ambient_sound", "voice"],
      guestMedia: ["picture", "ambient_sound"],
    })),
  );
  const { definition } = (await privateGameDefinition(await localWorldSource(directory)))!;
  expect(definition.policy).not.toHaveProperty("sharedGuests");
  const { tenantId, worldId, timelineId } = definition.state;
  const origin = "https://private.example";
  const storage = objectStorage();
  onTestFinished(() => storage.db.close());
  const store = openGameStore(durableObjectGameSql(storage), Date.now);
  async function startDesk(budget: number) {
    const world = await deskAndWorld(budget);
    onTestFinished(world.close);
    const games = openPrivateGames({
      scope: { tenantId, worldId, timelineId },
      spaces: definition.policy.spaceDefinitions.map((space) => space.id),
      definition,
      worldId,
      telemetry: {} as never,
      store,
      guest: { issuer: origin + "/private-games", audience: origin },
      issuers: [],
      keys: {},
      environment: "local",
      mediaDesk: { url: world.url, signer: world.signer, fetch: globalThis.fetch, cap: undefined },
    });
    const game = games.bind(async () => undefined);
    const client = new PrivateGameClient(origin, (input, init) =>
      game.fetch(new Request(input as URL, init)),
    );
    return { world, game, client };
  }
  const { world, game, client } = await startDesk(1_000_000);
  const ada = await client.start(undefined, { name: "Ada" });
  const id = ada.answer.gameId;
  const token = ada.token!;
  const settings = await client.readSettings(id, token, {
    presents: "both",
    forms: ["descriptions"],
  });
  expect(settings.forms).toEqual(["descriptions"]);
  expect(settings.media.picture).toEqual({ allowed: true });
  expect(settings.media.ambient_sound).toEqual({ allowed: true });
  expect(settings.media.voice).toEqual({ allowed: false, reason: "not_granted" });
  expect(settings.media.video).toEqual({ allowed: false, reason: "world_disallows" });
  expect(settings).not.toHaveProperty("mediaPass");
  const pass = await world.recorded.worldPass(
    "picture ambient_sound",
    `game:${id}:${ada.answer.guestId}`,
  );
  expect((await world.recorded.tickets.verifyPass(pass)).media).toEqual([
    "picture",
    "ambient_sound",
  ]);
  const text = await client.readSettings(id, token);
  expect(text.media.picture).toEqual({ allowed: false, reason: "client_cannot" });
  expect(text).not.toHaveProperty("mediaPass");
  const pictures = new MediaDeskPictures({ deskUrl: world.url });
  pictures.useSettings({ ...settings, mediaPass: pass });
  expect(await pictures.turn(ada.answer).picture).not.toBeNull();

  const other = await client.start(undefined, { name: "Eve" });
  const { invitation } = await client.invite(id, token);
  const bo = await client.join(invitation, undefined, { name: "Bo" });
  for (const body of [
    { answer: { ...ada.answer, gameId: other.answer.gameId } },
    { answer: bo.answer },
    { answer: ada.answer, before: bo.answer },
  ]) {
    const response = await fetch(world.url + "/pictures", {
      method: "POST",
      headers: { authorization: "Bearer " + pass },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "media-not-allowed" });
  }
  expect(world.draw).toHaveBeenCalledTimes(1);
  async function refused(path: string, status: number, error: string, bearer?: string) {
    const response = await game.fetch(
      new Request(origin + "/v1/private-games/" + path, {
        method: "POST",
        headers: bearer ? { authorization: "Bearer " + bearer } : {},
        body: JSON.stringify({ version: 1, presents: "both" }),
      }),
    );
    expect(response.status).toBe(status);
    const result = await response.json();
    expect(result).toMatchObject({ error });
    expect(result).not.toHaveProperty("mediaPass");
  }
  await refused("guest", 403, "guests-not-shared");
  const path = id + "/media/settings";
  await refused(path, 401, "invalid-token");
  await refused(path, 404, "unknown-game", other.token);
  await client.leave(id, bo.token!);
  await refused(path, 404, "unknown-game", bo.token);
  try {
    vi.setSystemTime((decodeJwt(token).exp! + 1) * 1000);
    await refused(path, 401, "invalid-token", token);
  } finally {
    vi.useRealTimers();
  }
  const spent = await startDesk(0);
  const stillAllowed = await spent.client.readSettings(id, token, { presents: "pictures" });
  expect(stillAllowed.media.picture).toEqual({ allowed: true });
  expect(stillAllowed).not.toHaveProperty("mediaPass");
});
