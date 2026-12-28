// test-tier: 1
// test-seconds: 15
// test-claim: An app reads, follows and selects only current living offers, replaying reordered keyed acts once.
// test-reason: Real MCP visibility, the visitor's journal and durable action claims must agree.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("lets only the app follow its player and choose a current act once", {
  timeout: 60_000,
}, async ({ onTestFinished }) => {
  const { call, client } = await (await guestWorlds(onTestFinished))("screen", true, undefined, {
    time: "either",
    policy: { steppedOutBody: "out" },
  });
  const { tools } = await client.listTools();
  for (const name of ["play_view_state", "play_view_act", "play_view_perceptions"]) {
    const tool = tools.find((tool) => tool.name === name);
    expect(tool?._meta?.ui).toEqual({ visibility: ["app"] });
    expect(tool?.inputSchema.properties).not.toHaveProperty("turnMedia");
  }
  const ben = (await call("play_join")).value.token;
  const say = (text: string, key: string) =>
    call("play_act", { token: ben, action: { kind: "say", text }, key });
  expect((await say("Before arrival.", "before")).value.outcome.status).toBe("committed");
  const { token } = (await call("play_join")).value;
  const state = await client.callTool({ name: "play_view_state", arguments: { token } });
  expect(state.content).toEqual([{ type: "text", text: expect.any(String) }]);
  const north = { kind: "go", exit: "north" };
  expect(state.structuredContent).toMatchObject({
    look: { place: { id: "beacon.hall" } },
    may: { act: expect.arrayContaining([north]) },
  });
  const follow = async (after: number, waitMs = 0) =>
    (await call("play_view_perceptions", { token, after, waitMs })).value;
  const start = await follow(0);
  expect(start.speech).toEqual([]);
  const waiting = follow(start.next, 10000);
  const text = "Meet by the stairs.";
  const said = await say(text, "greeting");
  expect(said.value.outcome.status).toBe("committed");
  const heard = await waiting;
  expect(heard.speech).toMatchObject([{ text }]);
  expect(heard.next).toBe(start.next + heard.items.length);
  expect((await follow(start.next)).items).toEqual(heard.items);
  expect((await call("play_look", { token })).value.speech).toMatchObject([{ text }]);
  const began = Date.now();
  expect(await follow(heard.next, 200)).toMatchObject({ items: [], next: heard.next });
  expect(Date.now() - began).toBeGreaterThanOrEqual(190);
  expect(
    (
      await client.callTool({
        name: "play_view_perceptions",
        arguments: { token, after: 0, waitMs: 30001 },
      })
    ).isError,
  ).toBe(true);
  const repeated = await call("play_act", {
    key: "greeting",
    action: { text, kind: "say" },
    token: ben,
  });
  expect(repeated.value.outcome).toEqual(said.value.outcome);
  const act = (action: object, key?: string) => call("play_view_act", { token, action, key });
  const refused = { error: true, value: { status: 422, error: "unlisted-action" } };
  expect(await act({ kind: "say", text: "Unlisted." })).toMatchObject(refused);
  expect(await act({ ...north, extra: true })).toMatchObject(refused);
  const moved = await act({ exit: "north", kind: "go" }, "move");
  expect(moved.value).toMatchObject({
    outcome: { status: "committed" },
    look: { place: { id: "beacon.gallery" } },
  });
  expect(await act(north)).toMatchObject(refused);
  expect((await act(north, "move")).value.outcome).toEqual(moved.value.outcome);
  expect((await act({ kind: "wait" }, "move")).value.error).toBe("key-reused");

  const room = await call("play_start", {
    token: ben,
    entry: "invited",
    time: "play",
    key: "room",
  });
  const visitor = (await call("play_join", { invitation: room.value.invitation })).value;
  const player = { token: visitor.token };
  await call("play_act", { token: room.value.token, action: { kind: "sleep", allowSkip: true } });
  const sleep = { kind: "sleep", minutes: 1 };
  const wait = { kind: "wait" };
  for (const action of [sleep, wait]) {
    expect((await call("play_leave", { ...player, stepOut: true })).value.outcome.status).toBe(
      "committed",
    );
    const away = (await call("play_view_state", player)).value;
    expect(away.look).toBeUndefined();
    expect(away.may.act).toEqual(expect.arrayContaining([wait, sleep]));
    expect(
      await call("play_view_act", { ...player, action: { ...sleep, minutes: 2 } }),
    ).toMatchObject(refused);
    const back = await call("play_view_act", { ...player, action });
    expect({
      action,
      error: back.value.error,
      status: back.value.outcome?.status,
      place: back.value.look?.place.id,
    }).toMatchObject({
      action,
      error: undefined,
      status: expect.stringMatching(/^(committed|waited)$/),
      place: "beacon.hall",
    });
  }
});
