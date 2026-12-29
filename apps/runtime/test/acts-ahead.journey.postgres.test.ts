// test-tier: 1
// test-seconds: 12
// test-claim: Private-world friends lift eight hours apart, follow through three places and hear why following stopped.
// test-reason: The invitation, offline response, play clock and private looks cross guest MCP, Workers and PostgreSQL.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";
import { truthOf } from "./world-fixture.js";

it("lifts eight hours later and follows until nightfall", { timeout: 60_000 }, async ({
  onTestFinished,
}) => {
  const chest = "beacon.chest";
  const night = "The light goes, and you look up.";
  const { call, fixture } = await (await guestWorlds(onTestFinished))("ahead", true, undefined, {
    time: "play",
    // Night falls nine hours after dawn, leaving an hour to lift and walk.
    // Two tides during the wait keep unrelated scheduled work small.
    decisionAndTideIntervalMs: 4n * 3_600_000n,
    dayLengthMs: 18n * 3_600_000n,
    policy: (policy) => ({
      carrying: true,
      rousing: [{ event: "environment.phase-changed", text: night }],
      mobility: {
        ...policy.mobility!,
        archetypes: policy.mobility!.archetypes.map((kind) =>
          kind.id === "beacon.chest-kind" ? { ...kind, mobility: "world" } : kind,
        ),
      },
    }),
    facts: [
      { subject: chest, fact: "mass", value: 20_000, secret: true },
      { subject: chest, fact: "people", value: 2 },
      { subject: chest, fact: "size", value: "two-person" },
    ],
  });
  const friend = (await call("start_world", { key: "trip" })).value;
  const helper = (await call("enter_world", { invitation: friend.invitation, allowSkip: true }))
    .value;
  const clock = async () =>
    Number(
      await truthOf(fixture as never)(
        `SELECT simulation_time FROM clockgrove.partition_states WHERE world_id='${friend.world.worldId}'`,
      ),
    );
  const act = async (token: string, tool: string, args: object) => {
    let { value } = await call(tool, { token, ...args });
    // Resume the same command when the world needs another exchange to catch up.
    while (value.outcome?.code === "world_catching_up")
      ({ value } = await call("shared_retry", { token, retry: value.outcome.retry }));
    expect(value.outcome, tool).toMatchObject({ status: "committed" });
    return value;
  };
  const stand = async (instruction: object, key: string) => {
    const { look } = await act(helper.token, "shared_stand", { instruction, key });
    expect(look.standing).toEqual({ private: true, instruction });
  };
  const back = async () => (await call("shared_look", { token: helper.token })).value;
  const request = "Will you lift the chest with me this evening?";
  await act(helper.token, "shared_whisper", { personId: friend.personaId, text: request });
  await stand({ kind: "lift", personaId: friend.personaId, objectId: chest }, "morning");
  const morning = await clock();
  const evening = await act(friend.token, "shared_sleep", { minutes: 480 });
  expect(evening.speech).toContainEqual(expect.objectContaining({ private: true, text: request }));
  expect((await clock()) - morning).toBe(28_800_000);
  const { look, outcome } = await act(friend.token, "shared_commons", {
    kind: "lift",
    personId: helper.personaId,
    objectId: chest,
  });
  expect(outcome.examined.text).toBe("It is heavy.");
  expect(look.lifts).toMatchObject([
    { state: "carrying", people: 2, bearers: [{ id: friend.personaId }, { id: helper.personaId }] },
  ]);
  expect(look).not.toHaveProperty("standing");
  const returned = await back();
  expect(returned.perceived).toContainEqual(expect.stringContaining("It is heavy."));
  expect(returned.standing).toEqual({ private: true, ended: "You lifted it together." });
  await act(friend.token, "shared_commons", { kind: "let-go" });
  await stand({ kind: "follow", personaId: friend.personaId }, "walk");
  for (const [exit, place] of [
    ["north", "beacon.gallery"],
    ["up", "beacon.tower"],
    ["down", "beacon.gallery"],
  ]) {
    const { look } = await act(friend.token, "shared_go", { exit });
    expect(look.place.id).toBe(place);
    expect(look.people).toMatchObject([{ id: helper.personaId }]);
    expect(look).not.toHaveProperty("standing");
  }
  await act(friend.token, "shared_sleep", { minutes: 60 });
  const returned = await back();
  expect(returned.perceived).toContainEqual(expect.stringContaining("It is heavy."));
  expect(returned.standing).toEqual({ private: true, ended: night });
});
