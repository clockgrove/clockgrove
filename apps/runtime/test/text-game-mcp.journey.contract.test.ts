import { createSimulatorPackPorts, seedGenesis } from "@clockgrove/simulator";
import {
  buildWorldPack,
  decodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
import { createTextGameMcpServer } from "../local/text-game-mcp.js";

it("issues independent guests and confines play and wins to each MCP connection", async ({
  onTestFinished,
}) => {
  const source = await buildVisitorWorldSource();
  const ports = { sha256: sha256Hex };
  const packPorts = createSimulatorPackPorts(ports);
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const path = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  const definition = {
    state: seeded.value.bundle.state,
    policy: { ...policy, spaceDefinitions: validated.value.spaces },
    points: [{ id: "charts", when: { kind: "moved", spaceId: "beacon.gallery" } }],
    win: { points: ["charts"] },
  } as const;

  async function connect() {
    const server = createTextGameMcpServer(definition);
    const client = new Client({ name: "visitor", version: "1.0.0" });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await server.connect(remote);
    await client.connect(local);
    onTestFinished(() => client.close());
    return async (name: string, args: Record<string, unknown> = {}, error = false) => {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError ?? false).toBe(error);
      const content = result.content[0];
      if (content?.type !== "text") throw new Error("Expected a text answer");
      return content.text;
    };
  }
  const [first, second] = await Promise.all([connect(), connect()]);
  await first("start_game", { guestId: "chosen" }, true);
  const a = JSON.parse(await first("start_game"));
  const b = JSON.parse(await second("start_game"));
  const c = JSON.parse(await first("start_game"));
  for (const key of ["guestId", "gameId"]) {
    const ids = [a[key], b[key], c[key]];
    expect(ids).toEqual([expect.any(String), expect.any(String), expect.any(String)]);
    expect(new Set(ids).size).toBe(3);
  }
  const scope = { gameId: a.gameId };
  const action = { kind: "move", exit: "north" };
  expect(JSON.parse(await second("act", { ...scope, action }, true))).toEqual({
    error: "unknown-game",
  });
  expect(JSON.parse(await first("act", { ...scope, action }))).toMatchObject({
    guestId: a.guestId,
    turn: 1,
    score: 1,
    outcome: "won",
    look: { spaceId: "beacon.gallery" },
  });
  expect(JSON.parse(await second("read_game", { gameId: b.gameId }))).toEqual(b);
  expect(JSON.parse(await second("act", { gameId: b.gameId, action }))).toMatchObject({
    guestId: b.guestId,
    turn: 1,
    score: 1,
    outcome: "won",
  });
  expect(JSON.parse(await first("why_score", scope))).toEqual([
    { id: "charts", cause: 2, event: { kind: "moved", spaceId: "beacon.gallery" } },
  ]);
  expect(JSON.parse(await first("undo", scope))).toEqual(a);
  expect(JSON.parse(await second("start_over", { gameId: b.gameId }))).toEqual(b);
});
