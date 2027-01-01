// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 14
// test-claim: Two Tallowmere guests build connected rooms, see a gesture once inside a built room,
//   make and name a lamp and pass a vote on the market's hours. Replay reproduces the head.
import { fileURLToPath } from "node:url";
import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import { decodeOpaqueId, decodePrivacyCeiling, PRIVACY_CATEGORIES } from "@clockgrove/contracts";
import { withClientTransaction } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { guestWorlds, line, visitor } from "./guest-shared-world.js";

const tallowmere = fileURLToPath(new URL("../../../worlds/tallowmere", import.meta.url));
const workshop = {
  name: "Potter's Workshop",
  description: "A low room of shelves and a cold kiln, smelling of wet clay.",
};
const loom = {
  name: "Willow Loom Room",
  description: "A narrow room where reed is soaked in tubs and woven on a frame.",
};
const loft = {
  name: "Drying Loft",
  description: "Slatted boards under the eaves, where pots and baskets dry in the draught.",
};
const lamp = {
  name: "Nightwatch Lamp",
  description: "A squat clay lamp thumbed with a crescent, its tallow wick trimmed short.",
};

it("lets two guests in Tallowmere build connected rooms, make and name a lamp and vote the market's hours, all replayed to the head", {
  timeout: 240_000,
}, async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call, world, fixture } = await start("tallowmere", true, tallowmere);
  const a = (await call("play_join")).value;
  const b = (await call("play_join")).value;
  expect(a.look.place.id).toBe("tallowmere.square");
  const go = async (token: string, exit: string) => {
    const { value } = await call("go", { token, exit });
    expect(value.outcome.status).toBe("committed");
    return value;
  };
  const commons = async (token: string, args: Record<string, unknown>) =>
    (await call("action", { token, ...args })).value;
  const done = (placeId: string, text: string) => ({
    status: "committed",
    changeNumber: expect.any(String),
    revision: expect.any(String),
    placeId,
    text,
  });

  await go(a.token, "yard");
  await go(a.token, "east plot");
  expect((await commons(a.token, { kind: "claim" })).outcome).toEqual(
    done("tallowmere.east-plot", "You claimed the east plot."),
  );
  const built = await commons(a.token, {
    kind: "build",
    exit: "workshop door",
    returnExit: "out",
    ...workshop,
  });
  expect(built.outcome).toEqual(done("tallowmere.east-plot", "You built Potter's Workshop."));
  expect(built.look.exits).toContainEqual({
    id: "workshop door",
    name: workshop.name,
    to: "tallowmere.lot-1",
  });
  await commons(a.token, {
    kind: "access",
    spaceId: "tallowmere.lot-1",
    entry: "invited",
    admit: [b.personaId],
  });

  await go(b.token, "yard");
  await go(b.token, "west plot");
  expect((await commons(b.token, { kind: "claim" })).outcome).toEqual(
    done("tallowmere.west-plot", "You claimed the west plot."),
  );
  const willow = await commons(b.token, {
    kind: "build",
    exit: "willow gate",
    returnExit: "out",
    ...loom,
  });
  expect(willow.look.exits).toContainEqual({
    id: "willow gate",
    name: loom.name,
    to: "tallowmere.lot-2",
  });
  await go(b.token, "willow gate");
  await go(b.token, "out");
  await go(b.token, "yard");
  await go(b.token, "east plot");

  // A shares her workshop; B, admitted, walks in and builds a loft onward from it.
  expect(
    (await commons(a.token, { kind: "share", spaceId: "tallowmere.lot-1", personaId: b.personaId }))
      .outcome,
  ).toEqual(
    done(
      "tallowmere.east-plot",
      `You shared ownership of Potter's Workshop with ${visitor(b.personaId).name}.`,
    ),
  );
  const inside = await go(b.token, "workshop door");
  expect(inside.look.place).toEqual({ id: "tallowmere.lot-1", ...workshop });
  expect(inside.look.exits).toContainEqual({
    id: "out",
    name: "the east plot",
    to: "tallowmere.east-plot",
  });
  await go(a.token, "workshop door");
  const text = "waves a welcome";
  expect((await call("emote", { token: a.token, text })).value.outcome.status).toBe("committed");
  const gestures = async () => (await call("play_look", { token: b.token })).value.speech;
  expect(await gestures()).toEqual([line(a.personaId, text, "emote")]);
  expect(await gestures()).toEqual([]);
  const lofted = await commons(b.token, {
    kind: "build",
    exit: "loft ladder",
    returnExit: "down",
    ...loft,
  });
  expect(lofted.outcome).toEqual(done("tallowmere.lot-1", "You built Drying Loft."));
  await go(b.token, "loft ladder");
  const watched = (await call("scene", { token: a.token })).value.perceived;
  expect(watched).toContain(`${visitor(b.personaId).name} builds ${loft.name}.`);
  const up = await go(a.token, "loft ladder");
  expect(up.look.place).toEqual({ id: "tallowmere.lot-3", ...loft });
  expect(up.look.exits).toEqual([{ id: "down", name: workshop.name, to: "tallowmere.lot-1" }]);
  expect(up.look.people).toEqual([visitor(b.personaId)]);
  // B resumes inside the loft, a lot the pack still declares unbuilt, and perceives A arrive.
  const resumed = (await call("play_join", { token: b.token })).value;
  expect(resumed.look.place).toEqual({ id: "tallowmere.lot-3", ...loft });
  expect(resumed.perceived).toEqual([`${visitor(a.personaId).name} moved into ${loft.name}.`]);

  // A makes a lamp from the market's stores and names it.
  expect((await commons(a.token, { kind: "make", recipeId: "lamp" })).outcome).toEqual(
    done("tallowmere.lot-3", "You made one clay lamp using 2 clay, 1 tallow."),
  );
  const named = await commons(a.token, { kind: "name", objectId: "made-1", ...lamp });
  expect(named.outcome).toEqual(
    done("tallowmere.lot-3", "You gave clay lamp the name Nightwatch Lamp."),
  );
  const seen = (await call("scene", { token: b.token })).value;
  expect(seen.perceived).toEqual([
    `${visitor(a.personaId).name} makes clay lamp.`,
    `${visitor(a.personaId).name} gives clay lamp the name ${lamp.name}.`,
  ]);
  expect(seen.made).toEqual([{ id: "made-1", ...lamp }]);

  // A proposes evening hours (her vote counts yes); B's yes passes it.
  const proposed = await commons(a.token, {
    kind: "propose",
    settingId: "tallowmere.market-hours",
    optionId: "evening",
  });
  expect(proposed.outcome).toEqual(
    done("tallowmere.lot-3", "You proposed afternoon and evening for market hours."),
  );
  const open = {
    settingId: "tallowmere.market-hours",
    optionId: "evening",
    yes: 1,
    no: 0,
    needed: 2,
    eligible: true,
    closesAt: expect.stringMatching(/^[0-9]+$/u),
  };
  expect(proposed.look.proposals).toEqual([{ id: expect.any(String), ...open }]);
  // B learns the proposal's id from a look, as any resident would.
  const [proposal] = (await call("scene", { token: b.token })).value.proposals;
  expect(proposal).toEqual(proposed.look.proposals[0]);
  const { tenantId, worldId, timelineId } = world.scope;
  const authorization: RuntimeAuthorizationContext = {
    tenantId: decodeOpaqueId(tenantId, "TenantId"),
    principalId: decodeOpaqueId(world.owner.principalId, "PrincipalId"),
    privacyCeiling: decodePrivacyCeiling({
      version: 1,
      allowedCategories: [...PRIVACY_CATEGORIES],
    }),
  };
  const client = fixture!.runtime;
  const deadline = await withClientTransaction(client, { authorization }, () =>
    client.query(
      `SELECT next_process_due_at::text AS due FROM clockgrove.partition_states
       WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3`,
      [tenantId, worldId, timelineId],
    ),
  );
  expect(deadline.rows).toContainEqual({ due: proposal.closesAt });
  const late = (await call("play_join")).value;
  expect(late.look.proposals).toEqual([
    {
      ...proposal,
      eligible: false,
      reason: "You gained a say after this proposal opened. You can vote on the next one.",
    },
  ]);
  const voted = await commons(b.token, { kind: "vote", proposalId: proposal.id, choice: "yes" });
  expect(voted.look.proposals).toBeUndefined();
  expect(voted.outcome).toEqual(
    done(
      "tallowmere.lot-3",
      "You voted yes on afternoon and evening for market hours, and the proposal passed.",
    ),
  );

  const { rows } = await withClientTransaction(client, { authorization }, () =>
    client.query(
      `SELECT payload->'fact' AS fact FROM clockgrove.events
          WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND event_type='visitor.commons'
          ORDER BY journal_position`,
      [tenantId, worldId, timelineId],
    ),
  );
  const facts = (rows as { fact: Record<string, unknown> }[]).map(({ fact }) => fact);
  expect(facts.map(({ action }) => action)).toEqual([
    "claim",
    "build",
    "access",
    "claim",
    "build",
    "share",
    "build",
    "make",
    "name",
    "propose",
    "vote",
  ]);
  expect(facts[7]).toEqual({
    action: "make",
    personaId: a.personaId,
    objectId: "made-1",
    recipeId: "lamp",
    spaceId: "tallowmere.lot-3",
    name: "clay lamp",
    description: "A palm-sized clay lamp with a tallow wick, warm to hold once lit.",
    consumed: [
      { material: "clay", quantity: 2 },
      { material: "tallow", quantity: 1 },
    ],
  });
  expect(BigInt(proposal.closesAt) - BigInt(String(facts[9]!.at))).toBe(86_400_000n);
  expect(facts[10]).toEqual({
    action: "vote",
    at: expect.stringMatching(/^[0-9]+$/u),
    personaId: b.personaId,
    proposalId: proposal.id,
    choice: "yes",
    outcome: "passed",
    settingId: "tallowmere.market-hours",
    optionId: "evening",
  });

  // Replay from birth through every commons event reproduces the committed head's state hash.
  const journal = (body: Record<string, unknown>) =>
    fetch(`${world.origin}/v1/runtime/journal`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${world.owner.credential}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ schemaVersion: 1, ...world.scope, ...body }),
    }).then((response) => response.json() as Promise<Record<string, unknown>>);
  const { journalHead } = await journal({});
  const { replay } = await journal({ replayTo: journalHead });
  expect(replay).toMatchObject({
    status: "replayed",
    start: "birth",
    eventsApplied: 26,
    revision: "11",
    matchesLive: true,
  });

  // A builder may build only from a space they own; B holds no share of A's plot.
  await go(b.token, "down");
  await go(b.token, "out");
  expect(
    (await commons(b.token, { kind: "build", exit: "shed", returnExit: "out", ...loft })).outcome,
  ).toMatchObject({
    status: "refused",
    code: "not-owner",
    reason: "The east plot belongs to someone else; its owner may share it with you.",
  });
});
