// test-tier: 1
// test-seconds: 20
// test-claim: A sentence picks from successive menus, stops at a refusal or eight acts, resumes warnings once and keeps speech whole.
// test-reason: Exercises the guest MCP tool, Worker and PostgreSQL command receipts.
import { expect, it } from "vitest";
import { adminSql } from "./admin-sql.js";
import { guestWorlds, moveNorth, pair } from "./guest-shared-world.js";

const objectId = "beacon.hammer";
const pickup = { kind: "pickup", objectId };
const drop = { kind: "drop", objectId };
const spoken = "Take the hammer and smash the glass and go north!";
const attempt = "Take it then drop it then fly away then go north";
const phone = "Say my number is 202-555-0100";
const share = `Go north then ${phone}`;
const chart = "Open the chart then go north";
const danger = "Take the hammer then smash the glass then go north";
const many = Array.from({ length: 9 }, (_, i) => (i % 2 ? "south" : "north"));

it("plays each act once from the menu left by the last", async ({ onTestFinished }) => {
  const { call, fixture } = await (await guestWorlds(onTestFinished))("several", true, undefined, {
    time: "play",
    testJudge: true,
    outbound: async (request) => {
      const body = await request.text();
      const { questions } = JSON.parse(body) as {
        questions: Record<string, { type: string; criteria?: object }>;
      };
      return Response.json({
        answers: Object.fromEntries(
          Object.entries(questions).map(([name, { type, criteria }]) => [
            name,
            type === "boolean"
              ? { type, probability: Number(name === "phone_number" && body.includes("555-0100")) }
              : { type, choice: Object.keys(criteria ?? {})[0] },
          ]),
        ),
      });
    },
    behavior: {
      places: [
        { placeId: "beacon.below", spaces: ["beacon.gallery", "beacon.hall", "beacon.store"] },
        { placeId: "beacon.above", spaces: ["beacon.tower"] },
      ],
    },
    policy: {
      uses: [
        {
          name: "unroll",
          before: "Unroll the chart",
          after: "The chart unfolds.",
          targetId: "beacon.desk",
          irreversible: true,
          requires: "closed",
          opens: true,
        },
      ],
    },
    refereeScript: {
      "Wave then go up then nod": { kind: "act", act: { kind: "emote" }, next: "3" },
      "go up then nod": { kind: "act", act: { kind: "move", exit: "up" }, next: "4" },
      nod: { kind: "act", act: { kind: "emote" } },
      [share]: { kind: "act", act: moveNorth, next: "4" },
      [phone]: { kind: "act", act: { kind: "say" } },
      [chart]: {
        kind: "act",
        act: { kind: "use", targetId: "beacon.desk", use: "unroll" },
        next: "5",
      },
      // Even a mistaken boundary cannot turn words spoken aloud into commands.
      [spoken]: { kind: "act", act: { kind: "say" }, next: "5" },
      "Mark it then deepen it": { kind: "mark", grade: 1, ...pair, next: "4" },
      "deepen it": { kind: "mark", grade: 2, ...pair },
      [attempt]: { kind: "act", act: pickup, next: "4" },
      "drop it then fly away then go north": {
        kind: "act",
        act: drop,
        previous: { act: pickup, words: attempt },
        next: "4",
      },
      "fly away then go north": { kind: "none", next: "4" },
      [danger]: { kind: "act", act: pickup, next: "5" },
      "smash the glass then go north": {
        kind: "act",
        act: { kind: "destroy", toolId: objectId, targetId: "beacon.glass" },
        next: "5",
      },
      "go north": { kind: "act", act: moveNorth },
      south: { kind: "act", act: { kind: "move", exit: "south" } },
      ...Object.fromEntries(
        many.map((exit, i) => [
          many.slice(i).join(" "),
          { kind: "act", act: { kind: "move", exit }, next: "2" },
        ]),
      ),
    },
  });
  const { token } = (await call("play_join")).value;
  const play = async (words: string, key: string, confirm?: string) => {
    const { error, text, value } = await call("play_act", {
      token,
      words,
      key,
      ...(confirm && { confirm }),
    });
    expect(error, text).toBe(false);
    return value;
  };
  const calls = () =>
    adminSql(
      fixture!.environment,
      "SELECT count(*) FROM clockgrove.feature_model_calls WHERE evidence->>'feature'='visitor-words'",
    );
  const line = await play(spoken, "say");
  expect(line.outcome).toMatchObject({
    status: "committed",
    text: `You said: ${spoken}`,
    ruling: { act: { kind: "say" } },
  });
  expect(line.results).toBeUndefined();
  expect(await calls()).toBe("1");
  const named = await call("play_act", { token, words: "Mark it then deepen it", ...pair });
  expect(named.value.results).toMatchObject([
    { outcome: { status: "committed", ruling: { mark: 1 } } },
    { outcome: { status: "committed", ruling: { mark: 2 } } },
  ]);
  const stopped = await play(attempt, "try");
  expect(stopped).toMatchObject({
    results: [
      { position: 1, outcome: { status: "committed", ruling: { act: pickup } } },
      { position: 2, outcome: { status: "committed", ruling: { act: drop } } },
      { position: 3, words: "fly away then", outcome: { status: "refused", code: "no-effect" } },
    ],
    stoppedAt: 3,
    untried: "go north",
  });
  expect((await play(attempt, "try")).results).toEqual(stopped.results);
  expect(await calls()).toBe("4");
  const limited = await play(many.join(" "), "walk");
  expect(limited.results).toMatchObject(
    many.slice(0, 8).map((exit) => ({
      words: exit,
      outcome: { status: "committed", ruling: { act: { kind: "move", exit } } },
    })),
  );
  expect(limited.untried).toBe("north");
  const warning = await play(chart, "chart");
  expect(warning.outcome).toMatchObject({ code: "confirmation-required" });
  const changed = await call("play_act", {
    token,
    words: danger,
    confirm: warning.outcome.confirm,
  });
  expect(changed.error).toBe(true);
  const opened = await play(chart, "chart", warning.outcome.confirm);
  expect(opened.results).toMatchObject([
    { outcome: { status: "committed", after: "The chart unfolds." } },
    { outcome: { status: "committed", ruling: { act: moveNorth } } },
  ]);
  await play("south", "back");
  const warned = await play(danger, "break");
  expect(warned).toMatchObject({
    stoppedAt: 2,
    untried: "go north",
    outcome: { code: "confirmation-required", confirm: expect.any(String) },
  });
  expect((await play(danger, "break")).results).toEqual(warned.results);
  const yes = () => play(danger, "break", warned.outcome.confirm);
  const accepted = await yes();
  expect(accepted.results).toMatchObject([
    { position: 2, outcome: { status: "committed" } },
    { position: 3, outcome: { status: "committed", ruling: { act: moveNorth } } },
  ]);
  expect((await yes()).results).toEqual(accepted.results);
  expect(await calls()).toBe("18");
  const guest = (await call("play_join")).value.token;
  const held = (await call("play_act", { token: guest, words: share })).value;
  expect(held).toMatchObject({
    stoppedAt: 2,
    outcome: { code: "personal-details", outcome: "refused", correction: expect.any(String) },
  });
  expect(held.outcome.confirmation).toBeUndefined();
  const cleared = (
    await call("play_act", { token: guest, words: share, ticket: held.outcome.correction })
  ).value;
  expect(cleared.results).toMatchObject([
    { position: 2, outcome: { status: "committed", text: `You said: ${phone}` } },
  ]);
  expect(cleared.look.place.id).toBe("beacon.gallery");
  const crossed = await call("play_act", {
    token,
    action: { kind: "attempt", text: "Wave then go up then nod" },
  });
  expect(crossed.value.results, crossed.value.outcome?.code).toMatchObject([
    { outcome: { status: "committed", text: "You emoted: Wave then" } },
    { outcome: { status: "committed", crossing: { spaceId: "beacon.tower" } } },
    { outcome: { status: "committed", text: "You emoted: nod" } },
  ]);
  expect(crossed.value.token).toEqual(expect.any(String));
  expect((await call("play_look", { token: crossed.value.token })).value.look.place.id).toBe(
    "beacon.tower",
  );
});
