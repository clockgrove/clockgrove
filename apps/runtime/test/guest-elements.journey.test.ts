// test-tier: 0
// test-seconds: 3
// test-claim: A guest on /mcp pours a carried holder and holds a lit light to a thing with the act
//   tool, and the client decodes the fire's cues, its record and a refused pour over HTTP
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { PrivateGameClient } from "../../../packages/client/src/index.js";
import { elementSource } from "../../../packages/simulator/test/fixtures/elements-game.js";
import { openPrivateGames } from "../local/private-games.js";
import { privateGameDefinition } from "../local/world-pack.js";
import { handleGuestMcpRequest } from "../src/guest-mcp.js";

const ORIGIN = "https://games.example";

it("pours and holds over /mcp as over HTTP, and the client reads what the fire did", async ({
  onTestFinished,
}) => {
  const source = await elementSource(
    [
      ["glass", "capacity", 4],
      ["glass", "holds", "water"],
      ["glass", "amount", 3],
      ["cistern", "capacity", 2],
      ["axe-01", "material", "straw"],
      ["hammer", "material", "brass"],
    ],
    { fire: true },
  );
  const { definition } = (await privateGameDefinition(source as never))!;
  const directory = await mkdtemp(join(tmpdir(), "guest-elements-"));
  const { tenantId, worldId, timelineId } = definition.state;
  const games = openPrivateGames({
    scope: { tenantId, worldId, timelineId },
    spaces: definition.policy.spaceDefinitions.map(({ id }) => id),
    definition,
    worldId,
    telemetry: {} as never,
    issuers: [],
    keys: {},
    directory,
    now: Date.now,
  });
  const { fetch } = games.bind(async () => undefined);
  const mcp = new Client(
    { name: "guest", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  onTestFinished(async () => {
    await mcp.close();
    await games.close();
    await rm(directory, { recursive: true, force: true });
  });
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
      fetch: async (url, init) => {
        const answer = await handleGuestMcpRequest(new Request(url, init), {
          games: fetch,
          ownOrigin: ORIGIN,
        });
        if (!(answer instanceof Response)) throw new Error("handed back");
        return answer;
      },
    }),
  );
  const client = new PrivateGameClient(ORIGIN, (input, init) =>
    fetch(new Request(input as URL, init)),
  );
  const { answer, token } = await client.start();
  const { gameId } = answer;
  const act = async (action: object) => {
    const result = await mcp.callTool({ name: "act", arguments: { gameId, token, action } });
    return JSON.parse((result.content as { text: string }[])[0]!.text);
  };
  const told = (seen: { facts: { subject: string; words: string }[] }, subject: string) =>
    seen.facts.filter((fact) => fact.subject === subject).map(({ words }) => words);
  const [jug, bucket, lantern, rag] = ["glass", "cistern", "hammer", "axe-01"].map(
    (name) => `beacon.${name}`,
  ) as [string, string, string, string];

  await act({ kind: "pickup", objectId: jug });
  const poured = await act({ kind: "pour", objectId: jug, into: bucket });
  expect(told(poured, bucket)).toContain("It holds 2 measures of water.");
  expect(told(poured, jug)).toContain("It is empty.");
  const dry = await client.act(gameId, token!, { kind: "pour", objectId: jug });
  expect(dry.refusal).toEqual({ code: "empty", reason: "The Jug is empty." });

  await act({ kind: "pickup", objectId: lantern });
  await act({ kind: "light", target: lantern });
  const held = await act({ kind: "hold", objectId: lantern, targetId: rag });
  expect(told(held, rag)).toContain("It is burning.");
  await act({ kind: "wait" });
  const { perceptions } = await client.perceptions(gameId, token!, { after: 0 });
  expect(perceptions.map(({ perception }) => perception)).toEqual([
    { kind: "fire", sense: "sight", text: "A fire burns here." },
    { kind: "fire", sense: "smell", text: "You smell smoke." },
    { kind: "fire", sense: "hearing", text: "You hear a fire crackle." },
  ]);
  expect((await client.thingHistory(gameId, token!, rag)).changes).toMatchObject([
    { thing: rag, act: "wait", how: "fire", from: "whole", to: "ash" },
  ]);
});
