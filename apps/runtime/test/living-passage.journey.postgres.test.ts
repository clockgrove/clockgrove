// test-tier: 1
// test-seconds: 20
// test-claim: A guest crosses between two live places, sees a desk picture there and both journals replay.
// test-reason: Requires the MCP server, PostgreSQL place owners, delivery queue and production HTTP media desk.
import { randomUUID } from "node:crypto";
import { exportJWK, generateKeyPair } from "jose";
import { expect, it } from "vitest";
import { startDesk } from "../../media-desk/src/main.js";
import { guestWorlds, journalOf } from "./guest-shared-world.js";

it("walks to the lantern room and sees it through the running desk", async ({ onTestFinished }) => {
  const desk = await generateKeyPair("EdDSA", { extractable: true });
  const world = await generateKeyPair("EdDSA", { extractable: true });
  const service = await startDesk({
    port: 0,
    parts: new Set(["pictures"]),
    worldId: "clockgrove.visitor-world",
    worldKey: await exportJWK(world.publicKey),
    deskKey: await exportJWK(desk.privateKey),
    ownerToken: randomUUID(),
  });
  onTestFinished(() => service.stop());
  const address = service.server.address();
  if (!address || typeof address === "string") throw new Error("Missing desk port");
  const tower = "beacon.tower";
  const start = await guestWorlds(onTestFinished);
  const running = await start("passage", true, undefined, {
    time: "play",
    steadyWeather: true,
    modelsOff: true,
    mediaDesk: {
      desk: { url: `http://127.0.0.1:${address.port}`, publicKey: await exportJWK(desk.publicKey) },
      signingKey: await exportJWK(world.privateKey),
    },
    policy: { allowedMedia: ["picture"], guestMedia: ["picture"] },
    behavior: {
      places: [
        { placeId: "beacon.below", spaces: ["beacon.gallery", "beacon.hall", "beacon.store"] },
        { placeId: "beacon.above", spaces: [tower] },
      ],
    },
  });
  const { call, client } = running;
  const { token, look } = (await call("play_join", { name: "Ada" })).value;
  expect(look.place.id).toBe("beacon.hall");
  const go = async (exit: string) =>
    (await call("play_act", { token, action: { kind: "go", exit } })).value;
  expect((await go("north")).look.place.id).toBe("beacon.gallery");
  const crossing = await go("up");
  expect(crossing.outcome).toMatchObject({ status: "committed", crossing: { spaceId: tower } });
  const journal = journalOf(running);
  await expect
    .poll(async () =>
      (await journal.events())
        .filter(({ type }) => type.startsWith("place."))
        .map(({ type }) => type),
    )
    .toEqual(["place.departed", "place.arrived"]);
  const arrival = await client.callTool({
    name: "play_look",
    arguments: { token: crossing.token, turnMedia: "pictures", presents: "pictures" },
  });
  const [first] = arrival.content as { text: string }[];
  expect(JSON.parse(first!.text).look.place).toMatchObject({ id: tower, name: "Lantern room" });
  expect(arrival.content).toContainEqual(
    expect.objectContaining({
      type: "image",
      mimeType: "image/png",
      data: expect.stringMatching(/^iVBOR/),
    }),
  );
  await journal.replays("beacon.gallery");
  await journal.replays(tower);
});
