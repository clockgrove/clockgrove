// test-tier: 1
// test-seconds: 20
// test-claim: A guest crosses between two live places, sees a factory picture, a friend calls back the hammer and both journals replay.
// test-reason: Requires the MCP server, PostgreSQL place owners, delivery queue and local media command.

import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";
import { wholeTool } from "./whole-turn.js";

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
  const friend = (await call("play_join", { name: "Bo" })).value.token;
  const hammer = "beacon.hammer";
  const axe = "beacon.axe-01";
  const carry = async (who: string, act: string, thingId = hammer) =>
    (await call("carry", { token: who, act, thingId })).value.outcome;
  expect(await carry(token, "pickup")).toMatchObject({ status: "committed" });
  expect(await carry(token, "pickup", axe)).toMatchObject({ status: "committed" });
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
  const lookRoom = async (args: Record<string, unknown>) =>
    (await client.callTool({ name: "play_look", arguments: args })).content as { text: string }[];
  const request = { token: crossing.token, turnMedia: "pictures", presents: "pictures" };
  const arrival = await wholeTool(await lookRoom(request), request, lookRoom);
  const [first] = arrival;
  expect(JSON.parse(first!.text).look.place).toMatchObject({ id: tower, name: "Lantern room" });
  expect(arrival).toContainEqual(
    expect.objectContaining({
      type: "image",
      mimeType: "image/png",
      data: expect.stringMatching(/^iVBOR/),
    }),
  );
  expect(await carry(friend, "recall")).toMatchObject({ status: "committed" });
  await expect
    .poll(async () =>
      (await journal.events()).flatMap(({ type, payload }) =>
        type.startsWith("place.")
          ? [type]
          : payload.fact?.kind === "recall-missed"
            ? [payload.fact]
            : [],
      ),
    )
    .toEqual(["place.departed", "place.arrived", "place.departed", "place.arrived"]);
  const upstairs = (await call("scene", { token: crossing.token })).value;
  expect(upstairs.perceived).toContain("Someone called back Hammer.");
  expect(upstairs.inventory).toEqual([axe]);
  expect(await carry(friend, "pickup")).toMatchObject({ status: "committed" });
  expect(await carry(friend, "recall")).toMatchObject({ code: "not-held" });
  const title = async (kind: string) =>
    (await call("action", { token: crossing.token, kind, objectId: axe })).value.outcome;
  expect(await title("own-claim")).toMatchObject({ status: "committed" });
  expect(await carry(friend, "recall", axe)).toMatchObject({ status: "committed" });
  await expect
    .poll(
      async () =>
        (await journal.events()).filter(({ payload }) => payload.fact?.kind === "recall-missed")
          .length,
    )
    .toBe(1);
  expect((await call("scene", { token: crossing.token })).value.inventory).toEqual([axe]);
  expect(await title("own-release")).toMatchObject({ status: "committed" });
  await call("play_leave", { token: crossing.token });
  expect(await carry(friend, "recall", axe)).toMatchObject({ status: "committed" });
  await expect
    .poll(
      async () => (await journal.events()).filter(({ type }) => type === "place.arrived").length,
    )
    .toBe(3);
  expect(await carry(friend, "pickup", axe)).toMatchObject({ status: "committed" });
  expect(
    (await journal.events()).flatMap(({ payload }) =>
      payload.fact?.kind === "recall-request" ? [[payload.fact.objectId, payload.fact.held]] : [],
    ),
  ).toEqual([
    [hammer, true],
    [axe, true],
    [axe, false],
  ]);
  await journal.replays("beacon.gallery");
  await journal.replays(tower);
});
