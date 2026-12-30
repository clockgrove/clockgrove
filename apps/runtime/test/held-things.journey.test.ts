// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 2
// test-claim: A thing put in an open chest shows in the look with its holder over HTTP through
//  the client SDK and over the guest /mcp, for the player who put it and another who joined
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { type PrivateGameAnswer, PrivateGameClient } from "../../../packages/client/src/index.js";
import { writeLighthouseGame } from "../../../packages/simulator/test/fixtures/winnability.js";
import { localWorldSource, privateGameDefinition } from "../local/world-pack.js";
import { handleGuestMcpRequest } from "../src/guest-mcp.js";
import { durableObjectGameSql, openGameStore } from "../src/private-game-store.js";
import { openPrivateGames } from "../src/private-games.js";

const origin = "https://held.example";
const pickup = { kind: "pickup", objectId: "beacon.hammer" };
const put = { kind: "put", objectId: "beacon.hammer", containerId: "beacon.chest" };
const inChest = { id: "beacon.chest", name: "Chest" };

/** node:sqlite as a Durable Object's SQL storage, the hosted store's own port. */
function storage() {
  const db = new DatabaseSync(":memory:");
  return {
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        const many = query.split(";").filter((part) => part.trim()).length > 1;
        if (many) db.exec(query);
        const rows = many ? [] : db.prepare(query).all(...(bindings as never[]));
        return { toArray: () => rows as Record<string, unknown>[] };
      },
    },
    transactionSync<T>(run: () => T): T {
      db.exec("BEGIN");
      try {
        const result = run();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

const held = (answer: PrivateGameAnswer) =>
  answer.look.ok ? answer.look.entities.find(({ id }) => id === "beacon.hammer") : undefined;

it("shows a thing put in the open chest with its holder over HTTP and /mcp, to one player or two", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), "held-things-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  await writeLighthouseGame(directory, { visitors: { maximum: 2 } }, "cyclic");
  const { definition } = (await privateGameDefinition(await localWorldSource(directory)))!;
  const { tenantId, worldId, timelineId } = definition.state;
  const games = openPrivateGames({
    scope: { tenantId, worldId, timelineId },
    spaces: [...new Set(definition.policy.spaceDefinitions.map((space) => space.id))],
    definition,
    worldId,
    telemetry: {} as never,
    store: openGameStore(durableObjectGameSql(storage()), Date.now),
    guest: { issuer: `${origin}/private-games`, audience: origin },
    issuers: [],
    keys: {},
    environment: "local",
  });
  const { fetch } = games.bind(async () => undefined);
  const client = new PrivateGameClient(origin, (input, init) =>
    fetch(new Request(input as URL, init)),
  );

  // Over HTTP, through the client SDK's decoder: Ada puts the hammer in the chest, Bo joins.
  const ada = await client.start(undefined, { name: "Ada" });
  const game = ada.answer.gameId;
  await client.act(game, ada.token!, pickup as never);
  const after = await client.act(game, ada.token!, put as never);
  expect(after.inventory).toEqual([]);
  expect(held(after)).toMatchObject({ name: "Hammer", container: inChest });
  const { invitation } = await client.invite(game, ada.token!);
  const bo = await client.join(invitation, undefined, { name: "Bo" });
  expect(held(await client.current(game, bo.token!))?.container).toEqual(inChest);

  // Over the guest /mcp, alone.
  const call = async (name: string, args: Record<string, unknown>) => {
    const answer = await handleGuestMcpRequest(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
      { ownOrigin: origin, games: (request) => fetch(request) },
    );
    if (!(answer instanceof Response)) throw new Error("handed back");
    const { result } = (await answer.json()) as { result: { content: { text: string }[] } };
    return JSON.parse(result.content[0]!.text) as Record<string, any>;
  };
  const started = await call("start_game", { name: "Cy" });
  const seat = { gameId: started.gameId, token: started.token };
  await call("act", { ...seat, action: pickup });
  const acted = await call("act", { ...seat, action: put });
  expect(held(acted as PrivateGameAnswer)?.container).toEqual(inChest);
  expect(held((await call("look", seat)).answer)?.container).toEqual(inChest);
});
