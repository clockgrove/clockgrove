// test-tier: 1
// test-seconds: 20
// test-claim: A guest crosses between two live places, sees a factory picture there and both journals replay.
// test-reason: Requires the MCP server, PostgreSQL place owners, delivery queue and local media command.
import { expect, it } from "vitest";

import { guestWorlds, journalOf } from "./guest-shared-world.js";

it("walks to the lantern room and sees it through the running factory", async ({
  onTestFinished,
}) => {
  const tower = "beacon.tower";
  const start = await guestWorlds(onTestFinished);
  const running = await start("passage", true, undefined, {
    time: "play",
    steadyWeather: true,
    modelsOff: true,
    mediaFactory: true,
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
