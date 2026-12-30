// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 2
// test-claim: Over the runtime's HTTP routes, through the client, a game that harms bodies admits
//   only players who agree, over /mcp too; a claimed thing is hit only after its claimer's yes,
//   breaks into pieces, mends another thing and is restored by the starter; and the history read
//   tells each visitor only what they may know.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { type PrivateGameAnswer, PrivateGameClient } from "../../../packages/client/src/index.js";
import { writeLighthouseGame } from "../../../packages/simulator/test/fixtures/winnability.js";
import { createTestIssuer } from "../local/test-issuer.js";
import { localWorldSource, privateGameDefinition } from "../local/world-pack.js";
import { handleGuestMcpRequest } from "../src/guest-mcp.js";
import { durableObjectGameSql, openGameStore } from "../src/private-game-store.js";
import { openPrivateGames } from "../src/private-games.js";

const origin = "https://breakage.example";
const fact = (subject: string, name: string, value: unknown) => ({
  subject,
  fact: name,
  status: "confirmed",
  value,
});
// An iron hammer, an oak settle, a pine desk already cracked; visitors know how to mend wood.
const FACTS = [
  fact("beacon.chair", "mass", 6000),
  fact("beacon.chair", "material", "oak"),
  fact("beacon.chair", "size", "two-person"),
  fact("beacon.desk", "condition", "cracked"),
  fact("beacon.desk", "mass", 30000),
  fact("beacon.desk", "material", "pine"),
  fact("beacon.hammer", "mass", 3000),
  fact("beacon.hammer", "material", "ash and iron"),
  fact("visitor", "mends", ["wood"]),
];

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

const said = (answer: PrivateGameAnswer, subject: string) =>
  answer.facts?.find((known) => known.subject === subject && known.fact === "condition")?.words;
const here = (answer: PrivateGameAnswer) =>
  answer.look.ok ? answer.look.entities.map((entity) => entity.id) : [];

it("plays damage over HTTP: agreed harm, claims, mending, the history each visitor may read and restore", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), "private-game-breakage-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  await writeLighthouseGame(directory, { visitors: { maximum: 3 }, harm: true }, "cyclic");
  const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
  manifest.facts = FACTS;
  await writeFile(join(directory, "manifest.json"), JSON.stringify(manifest));
  const { definition } = (await privateGameDefinition(await localWorldSource(directory)))!;
  const { tenantId, worldId, timelineId } = definition.state;
  const issuer = await createTestIssuer();
  const games = openPrivateGames({
    scope: { tenantId, worldId, timelineId },
    spaces: [...new Set(definition.policy.spaceDefinitions.map((space) => space.id))],
    definition,
    worldId,
    telemetry: {} as never,
    store: openGameStore(durableObjectGameSql(storage()), Date.now),
    guest: { issuer: `${origin}/private-games`, audience: origin },
    issuers: [issuer.setting],
    keys: {},
    environment: "local",
  });
  const { fetch } = games.bind(async () => undefined);
  const client = new PrivateGameClient(origin, (input, init) =>
    fetch(new Request(input as URL, init)),
  );

  // Bodies can be harmed here, so nobody comes in without agreeing to it.
  await expect(client.start(undefined, { name: "Ada" })).rejects.toMatchObject({ status: 400 });
  const ada = await client.start(undefined, { name: "Ada", agree: ["harm"] });
  // A program that plays for guests passes their agreement on over /mcp.
  const program = new Client({ name: "program", version: "1.0.0" });
  await program.connect(
    new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
      requestInit: { headers: { "Clockgrove-Program": await issuer.mint("program") } },
      fetch: async (url, init) =>
        (await handleGuestMcpRequest(new Request(url, init), {
          ownOrigin: origin,
          games: fetch,
        })) as Response,
    }),
  );
  const begin = async (args: object) => {
    const result = await program.callTool({ name: "start_game", arguments: { ...args } });
    return JSON.parse((result.content as { text: string }[])[0]!.text);
  };
  expect(await begin({ name: "Di" })).toMatchObject({ status: 400, error: "harm-not-agreed" });
  const di = await begin({ name: "Di", agree: ["harm"] });
  expect((await client.journal(di.gameId, di.token)).journal[0]).toMatchObject({
    kind: "started",
    agreed: ["harm"],
  });
  const game = ada.answer.gameId;
  const { invitation } = await client.invite(game, ada.token!);
  await expect(client.join(invitation, undefined, { name: "Bo" })).rejects.toMatchObject({
    status: 400,
  });
  const bo = await client.join(invitation, undefined, { name: "Bo", agree: ["harm"] });
  const seen = (await client.current(game, ada.token!)).people;
  const boId = seen.find(({ name }) => name === "Bo")!.id;
  // Each visitor's own journal keeps what they agreed to on coming in.
  for (const [token, kind] of [
    [ada.token!, "started"],
    [bo.token!, "joined"],
  ] as const)
    expect((await client.journal(game, token)).journal[0]).toMatchObject({
      kind,
      agreed: ["harm"],
    });

  // Ada claims the settle: Bo damages it only once she says yes.
  await client.act(game, ada.token!, { kind: "claim", objectId: "beacon.chair" });
  await client.act(game, bo.token!, { kind: "pickup", objectId: "beacon.hammer" });
  const hit = { kind: "hit", toolId: "beacon.hammer", targetId: "beacon.chair" } as const;
  expect((await client.act(game, bo.token!, hit)).refusal?.code).toBe("not-yours");
  await client.act(game, ada.token!, { kind: "allow", objectId: "beacon.chair", personId: boId });
  expect(said(await client.act(game, bo.token!, hit), "beacon.chair")).toBe("It is cracked.");
  const broke = await client.act(game, bo.token!, hit);
  expect(here(broke)).toEqual(
    expect.arrayContaining(["beacon.chair.piece-1", "beacon.chair.piece-2", "beacon.chair.heap"]),
  );
  expect(here(broke)).not.toContain("beacon.chair");

  // The starter reads every change, Bo his own, and Cy, who came later, only what a board shows.
  const changes = [
    { thing: "beacon.chair", act: "hit", by: boId, how: "blow", from: "whole", to: "cracked" },
    { thing: "beacon.chair", act: "hit", by: boId, how: "blow", from: "cracked", to: "broken" },
  ];
  const piece = "beacon.chair.piece-1";
  expect((await client.thingHistory(game, ada.token!, piece)).changes).toMatchObject(changes);
  expect((await client.thingHistory(game, bo.token!, piece)).changes).toMatchObject(changes);
  const second = await client.invite(game, ada.token!);
  const cy = await client.join(second.invitation, undefined, { name: "Cy", agree: ["harm"] });
  expect(await client.thingHistory(game, cy.token!, piece)).toEqual({
    changes: [],
    shows: "It is whole.",
  });

  // A board mends the cracked desk with the hammer, and the desk shows it.
  await client.act(game, bo.token!, { kind: "drop", objectId: "beacon.hammer" });
  await client.act(game, ada.token!, { kind: "pickup", objectId: "beacon.hammer" });
  const mended = await client.act(game, ada.token!, {
    kind: "mend",
    targetId: "beacon.desk",
    materialId: "beacon.chair.piece-2",
    toolId: "beacon.hammer",
  });
  expect(said(mended, "beacon.desk")).toBe("It is mended.");
  expect((await client.thingHistory(game, ada.token!, "beacon.desk")).changes).toMatchObject([
    { act: "mend", how: "mend", from: "cracked", to: "whole", used: "beacon.chair.piece-2" },
  ]);

  // Only the starter puts the settle back; its pieces go, and the record says so.
  const restore = { kind: "restore", objectId: "beacon.chair" } as const;
  expect((await client.act(game, bo.token!, restore)).refusal?.code).toBe("not-owner");
  const restored = await client.act(game, ada.token!, restore);
  expect(here(restored)).toContain("beacon.chair");
  expect(said(restored, "beacon.chair")).toBe("It is cracked.");
  expect(
    (await client.thingHistory(game, ada.token!, "beacon.chair")).changes.map(
      ({ how, to }) => `${how} ${to}`,
    ),
  ).toEqual(["blow cracked", "blow broken", "restore cracked"]);

  // Each player agreed, so a blow bruises a body.
  await client.act(game, ada.token!, { kind: "hit", toolId: "beacon.hammer", targetId: boId });
  expect((await client.current(game, bo.token!)).hurt).toBe("bruised");
  expect((await client.current(game, ada.token!)).hurt).toBeUndefined();
});
