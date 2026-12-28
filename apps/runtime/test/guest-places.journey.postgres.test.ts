// test-tier: 1
// test-seconds: 19
// test-claim: Town guest places follow play time, preserve identity and bans, and the play page resumes its guest.
// test-reason: The operator rule, guest authorization and page startup cross the Worker, MCP and PostgreSQL.

import { expect, it } from "vitest";
import { openPlayView } from "../../../templates/play-view/index.js";
import { guestWorlds, poster } from "./guest-shared-world.js";
import { truthOf } from "./world-fixture.js";

it("reclaims an idle place at the owner’s limit and remembers the returning guest", async ({
  onTestFinished,
}) => {
  const { world, call } = await (await guestWorlds(onTestFinished))("places", true, undefined, {
    time: "play",
    decisionAndTideIntervalMs: 4n * 3_600_000n,
    dayLengthMs: 24n * 3_600_000n,
  });
  const configure = async (guestLimit: number) => {
    const result = await poster(world.origin)(
      "/v1/runtime/private-worlds/rule",
      {
        version: 1,
        ...world.scope,
        worldsPerPerson: 1,
        guestIdleDays: 1,
        guestLimit,
      },
      world.owner.credential,
    );
    expect(result.status).toBe(200);
  };
  await configure(2);
  const ada = (await call("play_join", { name: "Ada", allowSkip: true })).value;
  const ben = (await call("play_join")).value;
  const full = { error: true, value: { error: "world-full" } };
  expect(await call("play_join")).toMatchObject(full);
  const sleep = async (minutes: number) => {
    const { value } = await call("shared_sleep", { token: ben.token, minutes });
    expect(value.outcome).toMatchObject({ status: "committed" });
  };
  await sleep(1439);
  expect(await call("play_join")).toMatchObject(full);
  await sleep(1);
  expect(await call("play_join")).toMatchObject({ error: false });
  const back = { token: ada.token };
  expect(await call("play_join", back)).toMatchObject(full);
  expect((await call("play_look", back)).error).toBe(true);
  await configure(3);
  expect(await call("play_join", back)).toMatchObject({
    error: false,
    value: { personaId: ada.personaId },
  });
  expect((await call("play_look", { token: ben.token })).value.look.people).toContainEqual({
    id: ada.personaId,
    name: "Ada",
    kind: "visitor",
  });
});

it("keeps a ban when the guest tries to join again", async ({ onTestFinished }) => {
  const { call, fixture } = await (await guestWorlds(onTestFinished))("ban", true);
  const { token, personaId } = (await call("play_join")).value;
  const sql = truthOf(fixture as never);
  expect(personaId).toMatch(/^persona-guest-[a-f0-9]+$/u);
  await sql(
    `UPDATE clockgrove.world_memberships SET banned_at=now(), revoked_at=now() WHERE persona_id='${personaId}'`,
  );
  expect((await call("play_join", { token })).error).toBe(true);
  expect((await call("play_look", { token })).error).toBe(true);
  expect(
    await sql(
      `SELECT bool_and(banned_at IS NOT NULL) FROM clockgrove.world_memberships WHERE persona_id='${personaId}'`,
    ),
  ).toBe("t");
});

it("resumes the play page guest on reload", async ({ onTestFinished }) => {
  const { client } = await (await guestWorlds(onTestFinished))("page", true);
  onTestFinished(() => sessionStorage.removeItem("clockgrove.play.guest"));
  const open = () =>
    openPlayView(client, (result) => {
      const block = result.content[0];
      if (result.isError || block?.type !== "text") throw new Error("Guest tool failed");
      return JSON.parse(block.text);
    });
  const first = await open();
  expect(first.personaId).toMatch(/^persona-guest-/u);
  const again = await open();
  expect(again.personaId).toBe(first.personaId);
  expect(again.token === first.token).toBe(true);
});
