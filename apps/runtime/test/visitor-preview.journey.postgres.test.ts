// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 15
// test-claim: Preview judges a visitor's act and skill attempt without advancing time, writing a receipt or revealing outcomes.
import { expect, it } from "vitest";
import {
  decodeBrowserScope,
  visitorRequest,
  WorldClient,
} from "../../../packages/client/src/index.js";
import { adminSql } from "./admin-sql.js";
import { guestScope, guestWorlds, poster } from "./guest-shared-world.js";

it("checks ordinary and skill acts and warnings without taking a turn", async ({
  onTestFinished,
}) => {
  const { call, world, fixture } = await (await guestWorlds(onTestFinished))(
    "preview",
    true,
    undefined,
    {
      time: "play",
      policy: ({ entities, spaces }) => ({
        entities: entities.map((item) =>
          item.id === "beacon.desk" ? { ...item, irreversibleUses: ["strike"] } : item,
        ),
        spaces: spaces.map((room) =>
          room.id === "beacon.hall"
            ? {
                ...room,
                exits: [
                  ...room.exits,
                  {
                    name: "gate",
                    to: "beacon.gallery",
                    requires: {
                      entityId: "beacon.chest",
                      state: "opened",
                      reason: "Open the chest.",
                    },
                  },
                ],
              }
            : room,
        ),
        games: [
          {
            id: "ramble",
            name: "Ramble",
            about: "See the lighthouse.",
            players: { min: 1, max: 2 },
            start: { on: "players" },
            tests: [
              {
                id: "climb",
                act: { kind: "moved", spaceId: "beacon.gallery" },
                does: "Climb the stair.",
                good: { happens: true, words: "Up in a breath." },
                fair: { happens: true, words: "Up you go." },
                poor: { happens: false, words: "You slip back down." },
              },
            ],
            endings: [
              {
                id: "dark",
                name: "Dark",
                how: "The oil runs out.",
                says: "It is dark.",
                when: { is: "elapsed", ms: 3600000 },
                result: "neither",
              },
            ],
          },
        ],
      }),
    },
  );
  const { token } = (await call("play_join")).value;
  const started = (
    await call("play_act", { token, action: { kind: "game-start", game: "ramble" } })
  ).value;
  expect(started.outcome).toMatchObject({ status: "committed" });
  const { gameId } = started.may.inputs.find((a: { kind: string }) => a.kind === "try");
  const scope = decodeBrowserScope(await guestScope(world.origin, token));
  const access = { scope, credential: async () => token };
  const client = new WorldClient(world.origin);
  const state = () =>
    adminSql(
      fixture!.environment,
      `SELECT to_jsonb(row) FROM (SELECT simulation_time, revision, clock_policy,
(SELECT count(*) FROM clockgrove.events WHERE world_id=s.world_id) AS events,
(SELECT count(*) FROM clockgrove.command_receipts WHERE world_id=s.world_id) AS receipts
FROM clockgrove.partition_states s WHERE world_id='${scope.worldId}') row`,
    );
  const other = (await call("play_join")).value.token;
  const before = await state();
  const desk = {
    kind: "use",
    toolId: "beacon.hammer",
    targetId: "beacon.desk",
    use: "strike",
  } as const;
  const attempt = {
    kind: "try",
    gameId,
    result: "poor",
    type: "visitor.move",
    action: { exit: "north" },
  } as const;
  expect(await client.previewVisitor(access, { kind: "examine", target: "beacon.desk" })).toEqual({
    status: "accepted",
  });
  expect(await client.previewVisitor(access, desk)).toEqual({
    status: "confirm",
    refusal: { code: "confirmation-required", reason: "This will permanently change Desk." },
  });
  expect(await client.previewVisitor(access, attempt)).toEqual({ status: "accepted" });
  expect(await client.previewVisitor(access, { ...attempt, gameId: "missing" })).toEqual({
    status: "refused",
    refusal: { code: "unknown-game", reason: "There is no such game being played." },
  });
  const gate = { kind: "move", exit: "gate" } as const;
  const no = await client.previewVisitor(access, gate);
  expect(no).toEqual({
    status: "refused",
    refusal: { code: "state-condition", reason: "Open the chest." },
  });
  expect(await client.previewVisitor(access, { ...attempt, action: { exit: "gate" } })).toEqual(no);
  const post = poster(world.origin);
  const context = await post(
    "/v1/runtime/visitors/state",
    { remember: false, version: 1, ...scope, revision: "stored" },
    token,
  );
  const seen = ((await context.json()) as { command: unknown }).command;
  const warning = visitorRequest(scope, seen, desk);
  const check = await post("/v1/runtime/visitors/preview", warning.body, token);
  expect(await check.json()).toEqual({
    status: "confirm",
    refusal: { code: "confirmation-required", reason: "This will permanently change Desk." },
  });
  const { body } = visitorRequest(scope, seen, attempt);
  const raw = await post("/v1/runtime/visitors/preview", body, token);
  expect(await raw.json()).toEqual({ status: "accepted" });
  expect((await post("/v1/runtime/visitors/preview", body, other)).status).toBe(403);
  expect(await state()).toEqual(before);
  expect((await post("/v1/runtime/commands", warning.body, token)).status).toBe(409);
  const warned = await state();
  expect(
    await client.previewVisitor(access, { ...desk, confirmCommandId: warning.commandId }),
  ).toEqual({ status: "accepted" });
  expect(await state()).toEqual(warned);
  expect((await post("/v1/runtime/commands", body, token)).status).toBe(200);
  expect(await state()).not.toEqual(warned);

  const own = (await call("play_start", { token, key: "own" })).value;
  const privateScope = decodeBrowserScope(await guestScope(world.origin, own.token));
  expect(privateScope.worldId).not.toEqual(scope.worldId);
  expect(
    await client.previewVisitor({ scope: privateScope, credential: async () => own.token }, gate),
  ).toEqual(no);
});
