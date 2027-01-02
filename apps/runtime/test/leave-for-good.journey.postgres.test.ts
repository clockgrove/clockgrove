// test-tier: 1
// test-seconds: 20
// test-claim: A stay that ends for good leaves nothing owned, learned or agreed behind, and the world's record says who ended it.
// test-reason: Entry, the player's records, the journal and its replay end one stay in one PostgreSQL transaction.

import { decodeCanonicalNode } from "@clockgrove/application";
import { expect, it } from "vitest";
import { guestWorlds, journalOf, poster } from "./guest-shared-world.js";
import { truthOf } from "./world-fixture.js";

const DESK = "beacon.desk";
const CHAIR = "beacon.chair";
const HAMMER = "beacon.hammer";

it("ends a stay for good, whoever ends it and wherever its player is", async ({
  onTestFinished,
}) => {
  const played = await (await guestWorlds(onTestFinished))("leaving", true, undefined, {
    time: "play",
    policy: { maximumPlayers: 6 },
  });
  const { call, world, fixture } = played;
  const sql = truthOf(fixture as never);
  const ok = async (name: string, args: Record<string, unknown>) => {
    const { error, text, value } = await call(name, args);
    expect(error, text).toBe(false);
    return value;
  };
  const act = async (token: string, action: object) =>
    (await ok("play_act", { token, action })).outcome;
  const done = { status: "committed" };
  const town = await ok("play_join", {});
  const start = { token: town.token, key: "ours", time: "play" };
  const ada = await ok("play_start", { ...start, name: "Ada" });
  const join = (args: object) => ok("play_join", { invitation: ada.invitation, ...args });
  const ben = await join({ name: "Ben", allowSkip: true });
  const cy = await join({ name: "Cy", allowSkip: true });
  const scope = { ...world.scope, ...ada.world };
  const journal = journalOf({ ...played, world: { ...world, scope } });
  const { worldId } = scope;
  const settled = async (personaId: string) => {
    const who = `(SELECT DISTINCT principal_id FROM clockgrove.world_memberships WHERE world_id='${worldId}' AND persona_id='${personaId}')`;
    const answer = await sql(`SELECT json_build_object(
      'media', (SELECT count(*) FROM clockgrove.media_consents WHERE world_id='${worldId}' AND principal_id=${who}),
      'saved', (SELECT count(*) FROM clockgrove.undo_points WHERE world_id='${worldId}' AND principal_id=${who} AND saved),
      'assists', (SELECT bool_and(guest_assists) FROM clockgrove.member_feed_cursors WHERE world_id='${worldId}' AND principal_id=${who}),
      'skips', (SELECT strpos(clock_policy::text, ${who}) > 0 FROM clockgrove.partition_states WHERE world_id='${worldId}'))`);
    return JSON.parse(String(answer)) as object;
  };
  const bodies = async (personaId: string) => {
    const rows = await journal.read(
      `SELECT value FROM clockgrove.partition_state_rows JOIN clockgrove.timelines USING (tenant_id,timeline_id)
        WHERE world_id=$1 AND collection='visitor' ORDER BY row_key`,
      [worldId],
    );
    return rows
      .map(({ value }) => decodeCanonicalNode(value) as Record<string, any>)
      .filter((body) => body.personaId === personaId)
      .sort((one, other) => one.turn - other.turn);
  };
  const departures = async () => {
    const response = await poster(world.origin)(
      "/v1/runtime/journal",
      { schemaVersion: 1, ...scope },
      world.owner.credential,
    );
    const { events } = (await response.json()) as { events: Record<string, any>[] };
    return events.flatMap(({ type, departure }) => (departure ? [{ type, ...departure }] : []));
  };

  for (const action of [
    { kind: "go", exit: "north" },
    { kind: "go", exit: "south" },
    { kind: "own-claim", objectId: DESK },
  ])
    expect(await act(ben.token, action)).toMatchObject(done);
  for (const action of [
    { kind: "own-claim", objectId: CHAIR },
    { kind: "own-allow", objectId: CHAIR, to: ben.personaId },
    { kind: "carry", act: "pickup", thingId: HAMMER },
  ])
    expect(await act(cy.token, action)).toMatchObject(done);
  await ok("play_undo", { token: ben.token, point: "save" });
  await ok("play_hint", { token: ben.token, assists: false });
  await sql(`INSERT INTO clockgrove.media_consents (tenant_id,world_id,principal_id,notice)
    SELECT DISTINCT tenant_id,world_id,principal_id,repeat('0',64) FROM clockgrove.world_memberships
     WHERE world_id='${worldId}' AND persona_id='${ben.personaId}'`);

  // An ordinary leave keeps all of it.
  await ok("play_leave", { token: ben.token });
  const owned = { status: "refused", code: "not-yours" };
  expect(await act(ada.token, { kind: "own-claim", objectId: DESK })).toMatchObject(owned);
  expect(await settled(ben.personaId)).toEqual({ media: 1, saved: 1, assists: false, skips: true });
  expect(await bodies(ben.personaId)).toMatchObject([{ spaceId: null, moves: 2 }]);
  expect(await departures()).toEqual([]);
  await ok("play_look", { token: ada.token });

  // Already away, Ben gives up the way back: nobody sees him go again.
  expect((await ok("play_leave", { token: ben.token, permanent: true })).outcome).toMatchObject(
    done,
  );
  const quiet = await ok("play_look", { token: ada.token });
  expect(quiet.perceived).toEqual([]);
  const byBen = { type: "visitor.ended", personaId: ben.personaId, forGood: true };
  expect(await departures()).toEqual([byBen]);
  expect(await settled(ben.personaId)).toEqual({ media: 0, saved: 0, assists: true, skips: false });
  expect(await act(ada.token, { kind: "own-claim", objectId: DESK })).toMatchObject(done);

  const { invitation } = await ok("play_invite", { token: ada.token });
  const again = await ok("play_join", { token: ben.token, invitation });
  expect(again).toMatchObject({ personaId: ben.personaId });
  const [ended, fresh, ...others] = await bodies(ben.personaId);
  expect(others).toEqual([]);
  expect(ended).toMatchObject({ playerName: "Ben", spaceId: null, discoveries: [], crossings: [] });
  expect(fresh).toMatchObject({ playerName: "Ben", discoveries: [], crossings: [] });
  expect(fresh!.worldMembershipId).not.toBe(ended!.worldMembershipId);
  for (const body of [ended, fresh])
    for (const kept of ["moves", "knowHow", "lessons", "tiredUntil"])
      expect(body).not.toHaveProperty(kept);
  // The yes Cy gave him ended with that stay.
  expect(await act(ben.token, { kind: "carry", act: "pickup", thingId: CHAIR })).toMatchObject({
    status: "refused",
  });

  // A removal in the room: what Cy held lies there, and it and the chair are nobody's.
  await ok("play_remove", { token: ada.token, personId: cy.personaId });
  const byAda = {
    type: "VisitorTransition",
    personaId: cy.personaId,
    forGood: true,
    by: ada.personaId,
  };
  expect(await departures()).toEqual([byAda, byBen]);
  expect(await settled(cy.personaId)).toMatchObject({ skips: false });
  expect(await act(ben.token, { kind: "carry", act: "pickup", thingId: HAMMER })).toMatchObject(
    done,
  );
  expect(await act(ben.token, { kind: "own-claim", objectId: CHAIR })).toMatchObject(done);
  await journal.replays(scope.spaceId);

  // An undo to before the removal asks nothing of Cy, and does not bring him back.
  const asked = await call("play_undo", { token: ada.token });
  expect(asked.value.outcome).toMatchObject({ waiting: [ben.personaId] });
  const { undoId } = asked.value.outcome;
  expect(
    (await ok("play_undo", { token: ben.token, undoId, answer: "agree" })).outcome,
  ).toMatchObject(done);
  expect(await bodies(cy.personaId)).toMatchObject([{ spaceId: null, crossings: [] }]);
  expect(await act(ada.token, { kind: "own-claim", objectId: CHAIR })).toMatchObject(done);
  expect(await act(ada.token, { kind: "carry", act: "pickup", thingId: HAMMER })).toMatchObject(
    done,
  );
  await ok("play_join", { token: ben.token, worldId });
  await journal.replays(scope.spaceId);

  await ok("play_leave", { token: ada.token, permanent: true });
  expect(await call("play_start", start)).toMatchObject({
    error: true,
    value: { error: "world-left" },
  });
  const last = await ok("play_leave", { token: ben.token, permanent: true });
  expect(last.outcome.status, JSON.stringify(last)).toBe("refused");
  await journal.replays(scope.spaceId);
});
