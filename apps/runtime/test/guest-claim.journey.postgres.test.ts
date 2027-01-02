// test-tier: 1
// test-seconds: 49
// test-claim: A signed-in refuge keeper keeps their name, place, belongings, commitments and history, including a witness’s regard.
// test-reason: An MCP transfer and an independent owner inspection must agree on the same world and person.
import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it, onTestFinished } from "vitest";
import { decodeBrowserScope, WorldClient } from "../../../packages/client/src/index.js";
import { member } from "./account-tools.js";
import { adminSql } from "./admin-sql.js";
import { guestWorlds } from "./guest-shared-world.js";
import { waitForShove } from "./wait-for-shove.js";

it("keeps the refuge keeper's stall, trade, vote and history", async () => {
  const opening = "A mountain refuge needs supplies before winter.";
  const start = await guestWorlds(onTestFinished);
  const { world, call, fixture } = await start("refuge", true, undefined, {
    tellDeeds: true,
    steadyWeather: true,
    stacks: { "axe-01": ["log", 20], chair: ["coin", 4] },
    behavior: {
      shops: { schemaVersion: 1, money: "coin", listings: [] },
      trading: { schemaVersion: 1, maxOpenOffers: 64, maxPlayerOffers: 8 },
    },
    policy: ({ mobility }) => ({
      mobility: {
        ...mobility,
        archetypes: mobility!.archetypes.map((a) =>
          a.id === "beacon.chest-kind" ? { ...a, mobility: "world" } : a,
        ),
      },
      opening,
      notebook: true,
      commons: {
        builderRoles: ["world-member"],
        residentRoles: ["world-member"],
        claimable: ["beacon.hall"],
        claims: {
          standing: "stays",
          lapse: { afterMs: 86400000, warnMs: 3600000, tending: ["keep"] },
        },
        lots: [],
        materials: [],
        recipes: [],
        quorum: 3,
        settings: [
          {
            id: "supply",
            name: "Next delivery",
            kind: "choice",
            options: [
              { id: "wool", label: "Wool" },
              { id: "tea", label: "Tea" },
            ],
            initial: "wool",
          },
        ],
      },
    }),
  });
  const { token, personaId } = (await call("play_join", { name: "Fern" })).value;
  const friend = (await call("play_join", { name: "Ray" })).value;
  const act = async (action: object, as = token) => {
    const { value } = await call("play_act", { token: as, action });
    expect(value.outcome, JSON.stringify([action, value.outcome?.reason])).toMatchObject({
      status: "committed",
    });
    return value.look;
  };
  await act({ kind: "claim" });
  const stockId = "beacon.axe-01",
    tillId = "beacon.chair";
  for (const thingId of [stockId, tillId]) {
    await act({ kind: "carry", act: "pickup", thingId });
    await act({ kind: "own-claim", objectId: thingId });
    await act({ kind: "carry", act: "drop", thingId });
  }
  await act({ kind: "stall-post", stockId, tillId, unitPrice: 12 });
  const give = "beacon.hammer",
    want = "beacon.chest";
  await act({ kind: "carry", act: "pickup", thingId: give });
  await act({ kind: "carry", act: "pickup", thingId: want }, friend.token);
  await act({ kind: "trade-offer", give, want, to: friend.personaId });
  const offers = async () =>
    (await call("play_look", { token: friend.token, plot: {} })).value.plot.offers;
  const trades = await offers();
  expect(trades).toMatchObject([
    { from: { id: personaId, name: "Fern" }, give: { id: give }, want: { id: want } },
  ]);
  // The electorate freezes at opening. Leave the deciding vote until after sign-in.
  const third = (await call("play_join", { name: "Ash" })).value;
  const [{ id: proposalId }] = (
    await act({ kind: "propose", settingId: "supply", optionId: "tea" }, friend.token)
  ).proposals;
  await act({ kind: "vote", proposalId, choice: "yes" });
  await act({ kind: "say", text: "Bring the tea." }, friend.token);
  const actorId = decodeOpaqueId("beacon.master", "ObjectId");
  await act({ kind: "shove", characterId: actorId });
  await adminSql(
    fixture!.environment,
    `UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-inspect'),privacy_ceiling='{"version":1,"allowedCategories":["public_scene","operator_evidence","private_cognition"]}' WHERE principal_id='principal-runtime'`,
  );
  const inspect = () =>
    new WorldClient(world.origin).inspectResidentBeliefs(
      async () => world.owner.credential,
      { version: 1, ...decodeBrowserScope(world.scope), actorId },
      new AbortController().signal,
    );
  await waitForShove(fixture!.environment, personaId);
  const remembered = await inspect();
  expect(remembered.beliefs).toContainEqual(
    expect.objectContaining({ words: expect.stringContaining("Fern") }),
  );
  expect(remembered.regard).toContainEqual(
    expect.objectContaining({ personId: personaId, name: "Fern", response: "avoid" }),
  );
  const before = (await call("play_look", { token })).value.look;
  expect(before.claims).toMatchObject([{ spaceId: "beacon.hall" }]);
  const notes = (await call("play_notebook", { token })).value.entries;
  expect(notes).toContainEqual(expect.objectContaining({ said: "Bring the tea." }));
  expect(before.proposals).toMatchObject([{ id: proposalId, yes: 2, no: 0, needed: 3 }]);
  const { pass } = (await call("make_pass", { token })).value;
  const account = await member(world.origin, world.player.credential);
  const arrival = await account("use_pass", { pass });
  expect(arrival).toMatchObject({
    personaId,
    look: { place: before.place, claims: before.claims, proposals: before.proposals },
  });
  const play = (name: string, args = {}) => account(name, { token: arrival.token, ...args });
  expect((await play("play_notebook")).entries).toEqual(notes);
  expect((await play("play_recap")).opening).toBe(opening);
  expect((await call("play_look", { token: friend.token })).value.look.people).toContainEqual({
    id: personaId,
    name: "Fern",
    kind: "visitor",
  });
  expect(await offers()).toEqual(trades);
  expect(await inspect()).toMatchObject({ beliefs: remembered.beliefs, regard: remembered.regard });
  await play("play_act", { action: { kind: "vote", proposalId, choice: "yes" } });
  expect((await play("play_look")).look.proposals).toEqual(before.proposals);
  const decided = await act({ kind: "vote", proposalId, choice: "yes" }, third.token);
  expect(decided.settings).toContainEqual(
    expect.objectContaining({ settingId: "supply", optionId: "tea" }),
  );
  for (const action of [
    { kind: "trade-withdraw", tradeId: trades[0].id },
    { kind: "carry", act: "drop", thingId: give },
    { kind: "stall-withdraw" },
    { kind: "share", spaceId: "beacon.hall", personaId: friend.personaId },
  ])
    expect((await play("play_act", { action })).outcome).toMatchObject({ status: "committed" });
});
