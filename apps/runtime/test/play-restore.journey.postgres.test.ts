// test-tier: 1
// test-seconds: 35
// test-claim: Only the starter can confirm restoration, with support checks, game help and witness history.
// test-reason: Exercises MCP, kept-world authority, the command transaction and PostgreSQL journal replay.
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { adminSql } from "./admin-sql.js";
import { guestWorlds, poster } from "./guest-shared-world.js";

const hammer = "beacon.hammer",
  chair = "beacon.chair",
  desk = "beacon.desk";
const facts = [
  { subject: "beacon.axe-01", fact: "heat", value: "burning" },
  { subject: "beacon.axe-01", fact: "material", value: "paper" },
  { subject: chair, fact: "mass", value: 6000 },
  { subject: chair, fact: "material", value: "oak" },
  { subject: "beacon.chest", fact: "mass", value: 2000 },
  { subject: "beacon.chest", fact: "material", value: "glass" },
  { subject: desk, fact: "mass", value: 5000 },
  { subject: desk, fact: "material", value: "wood" },
  { subject: hammer, fact: "mass", value: 3000 },
  { subject: hammer, fact: "material", value: "iron" },
];
const game = {
  id: "repair",
  name: "Repair",
  about: "Save the lighthouse.",
  players: { min: 1, max: 2 },
  start: { on: "world" },
  restoreCountsAsHelp: true,
  endings: [
    {
      id: "dark",
      name: "Dark",
      how: "Time runs out.",
      says: "It is dark.",
      when: { is: "elapsed", ms: 3600000000 },
      result: "neither",
    },
  ],
};
it("returns a broken support and then its fallen part, with a witnessed record", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const { call, world, fixture } = await start("restore", true, undefined, {
    time: "play",
    facts,
    steadyWeather: true,
    decisionAndTideIntervalMs: 30000n,
    elementClasses: [{ material: "paper", class: "tinder", status: "confirmed" }],
    policy: (base) => ({
      mobility: {
        ...base.mobility,
        archetypes: [...base.mobility!.archetypes, { id: "beacon.glass-kind", mobility: "world" }],
      },
      livingOnly: true,
      games: [game],
      game: {
        fire: true,
        visitors: { maximum: 3 },
        structure: [
          { id: chair, part: "post", bears: 30000 },
          { id: desk, part: "panel", restsOn: [chair], bears: 0 },
        ],
      },
    }),
  });
  const ask = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await call(name, args);
    expect(result.error, JSON.stringify(result.value.error)).toBe(false);
    return result.value;
  };
  const town = await ask("play_join");
  const {
    token,
    invitation,
    world: scope,
  } = await ask("play_start", {
    token: town.token,
    key: "own",
    entry: "invited",
    time: "play",
  });
  const friend = await ask("play_join", { invitation });
  const play = async (action: object, by = token) => await ask("play_act", { token: by, action });
  const act = async (action: object) => {
    const result = await play(action);
    expect(result.outcome).toMatchObject({ status: "committed" });
    return result.look;
  };
  const restore = (targetId: string) => ({ kind: "restore", targetId });
  expect((await play(restore(chair), town.token)).outcome.code).toBe("policy-denied");
  await act({ kind: "carry", act: "pickup", thingId: hammer });
  const hit = { kind: "hit", toolId: hammer, targetId: chair };
  await act(hit);
  const warning = (await play(hit)).outcome;
  expect(warning.code).toBe("confirmation-required");
  const broken = await act({ ...hit, confirm: warning.confirm });
  expect(broken.things.map((t: { id: string }) => t.id)).not.toContain(chair);
  expect((await play(restore(chair), friend.token)).outcome.code).toBe("policy-denied");
  expect((await play(restore(desk))).outcome).toMatchObject({
    code: "missing-support",
    reason: expect.stringContaining("Check Chair."),
  });
  expect((await ask("play_look", { token })).may.act).toContainEqual(restore(chair));
  expect((await ask("play_look", { token: friend.token })).may.act).not.toContainEqual(
    restore(chair),
  );
  // A piece can break in turn. Its name lives on the piece, outside the pack.
  const board = chair + ".piece-1";
  const hitBoard = { ...hit, targetId: board };
  await act(hitBoard);
  const destroy = async (targetId: string, by = token) => {
    const action = { ...hit, targetId };
    const warning = (await play(action, by)).outcome;
    expect(warning.code).toBe("confirmation-required");
    expect((await play({ ...action, confirm: warning.confirm }, by)).outcome.status).toBe(
      "committed",
    );
  };
  await destroy(board);
  const returnBoard = (await play(restore(board))).outcome;
  expect(returnBoard.code).toBe("confirmation-required");
  const sql = (query: string) => adminSql(fixture!.environment, query);
  await sql(`INSERT INTO clockgrove.media_shelf
    (tenant_id,world_id,kind,key,dispatch,origin_world,budget_world,state,ceiling,spent,frame,holder,personas,things,place,light,scene)
    SELECT tenant_id,world_id,'painting','before-restore',gen_random_uuid(),world_id,clockgrove.governing_world(tenant_id,world_id),
      'kept',10,8,'picture','viewer','{}',ARRAY['${board}'],'hall','daylight','{}'
    FROM clockgrove_birth.kept_worlds WHERE world_id='${scope.worldId}'`);
  await act({ ...restore(board), confirm: returnBoard.confirm });
  expect(
    await sql(
      "SELECT convert_from(frame,'UTF8') FROM clockgrove.media_shelf WHERE key='before-restore'",
    ),
  ).toBe("picture");
  const boardHistory = await ask("play_why", { token: friend.token, thing: board });
  expect(boardHistory.entries).toContainEqual(
    expect.objectContaining({ text: expect.stringContaining("board was restored.") }),
  );
  const preview = (await play(restore(chair))).outcome;
  expect(preview).toMatchObject({
    code: "confirmation-required",
    reason: expect.stringContaining("Remaining pieces"),
  });
  expect(preview.reason).toContain("counts as help");
  expect((await play({ ...restore(chair), confirm: warning.confirm })).outcome.code).toBe(
    "invalid-input",
  );
  const back = await act({ ...restore(chair), confirm: preview.confirm });
  const ids = back.things.map((t: { id: string }) => t.id);
  expect(ids).toContain(chair);
  expect(ids).not.toContain(chair + ".piece-1");
  expect((await ask("play_games", { token })).playing[0].players[0].assisted).toBe(true);
  const seen = await ask("play_look", { token: friend.token });
  const restored = seen.items.find(
    (item: { text?: string }) => item.text === "Chair was restored.",
  );
  expect(restored).toBeDefined();
  expect(
    (await ask("play_why", { token: friend.token, eventIds: restored.eventIds })).events,
  ).toMatchObject([{ text: "Chair was restored.", why: { modality: "sight" } }]);
  const why = await ask("play_why", { token: friend.token, thing: chair });
  expect(why.entries).toContainEqual(
    expect.objectContaining({ text: expect.stringContaining("was restored") }),
  );
  expect((await play({ kind: "go", exit: "north" }, friend.token)).outcome.status).toBe(
    "committed",
  );
  const stand = (await play(restore(desk))).outcome;
  expect(stand.reason).toContain("stand again");
  await act({ ...restore(desk), confirm: stand.confirm });
  expect((await play(restore(desk))).outcome.code).toBe("not-lost");
  const away = await ask("play_why", { token: friend.token, thing: desk });
  expect(away.entries).not.toContainEqual(
    expect.objectContaining({ text: expect.stringContaining("was restored") }),
  );
  const ash = restore("beacon.axe-01");
  const ashes = (await play(ash)).outcome;
  expect(ashes).toMatchObject({
    code: "confirmation-required",
    reason: expect.stringContaining("whole, cold, dry and empty"),
  });
  const whole = await act({ ...ash, confirm: ashes.confirm });
  expect(whole.elements).toContainEqual(
    // A play interval in the sun warms the cold, dry thing after its return.
    { id: ash.targetId, wetness: "dry", heat: "warm" },
  );
  const glass = "beacon.glass",
    chest = "beacon.chest";
  await act({ kind: "carry", act: "pickup", thingId: glass });
  await act({ kind: "put", objectId: glass, containerId: chest });
  await destroy(glass);
  await destroy(chest);
  const loose = (await play(restore(glass))).outcome;
  expect(loose.reason).toContain("on the ground");
  const floor = await act({ ...restore(glass), confirm: loose.confirm });
  expect(floor.things).toContainEqual(expect.objectContaining({ id: glass }));
  const journal = async (body: object) => {
    const response = await poster(world.origin)(
      "/v1/runtime/journal",
      { schemaVersion: 1, ...scope, ...body },
      world.owner.credential,
    );
    return (await response.json()) as Record<string, unknown>;
  };
  expect(await journal({ replayTo: (await journal({})).journalHead })).toMatchObject({
    replay: { status: "replayed", matchesLive: true },
  });
  // A signed town member uses the same visitor commands as the play tools.
  const post = poster(world.origin);
  const { tenantId, worldId, timelineId } = world.scope;
  const owner = async (type: string, payload: object) => {
    const ctx = await post(
      "/v1/runtime/visitors/context",
      { version: 1, ...world.scope },
      world.owner.credential,
    );
    const member = (await ctx.json()) as Record<string, string>;
    const commandId = crypto.randomUUID();
    const result = await post(
      "/v1/runtime/commands",
      {
        schemaVersion: 1,
        ...world.scope,
        routingEpoch: member.routingEpoch,
        authorityEpoch: member.authorityEpoch,
        command: encodeCanonicalNode({
          schemaVersion: 1,
          commandId,
          type,
          target: { version: 1, tenantId, worldId, timelineId, kind: "world", id: worldId },
          expected:
            type === "visitor.join" ? {} : { partitionRevision: BigInt(member.partitionRevision!) },
          issuedAt: new Date().toISOString(),
          context: { version: 1, correlationId: commandId, requestId: commandId },
          attribution: {
            worldMembershipId: member.worldMembershipId,
            personaId: member.personaId,
            effectiveActorId: member.personaId,
            causalRootActionId: commandId,
          },
          payload: { schemaVersion: 1, ...payload },
        }),
      },
      world.owner.credential,
    );
    return decodeCanonicalNode(await result.json()) as {
      commandId: string;
      value: { status: string; refusal?: { code: string } };
    };
  };
  expect((await owner("visitor.join", {})).value.status).toBe("committed");
  const carry = await play({ kind: "carry", act: "pickup", thingId: hammer }, town.token);
  expect(carry.outcome.status).toBe("committed");
  await destroy(chest, town.token);
  const action = restore(chest);
  expect((await play(action, town.token)).outcome.code).toBe("policy-denied");
  const allowed = await owner("visitor.use", { action });
  expect(allowed.value.refusal?.code).toBe("confirmation-required");
  expect(
    (await owner("visitor.use", { action, confirmCommandId: allowed.commandId })).value.status,
  ).toBe("committed");
});

it("honors the author's refusal even for the starter", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call } = await start("disabled", true, undefined, {
    time: "play",
    policy: { livingOnly: true, allowRestore: false },
  });
  const { token } = (await call("play_start")).value;
  const tried = await call("play_act", { token, action: { kind: "restore", targetId: chair } });
  expect(tried.value.outcome).toMatchObject({ status: "refused", code: "policy-denied" });
});
