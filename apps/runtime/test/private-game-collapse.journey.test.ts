// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 2
// test-claim: Over the runtime's HTTP routes, through the client, a visitor who could tell is
//   warned before bringing parts down, and the history read tells what fell, in what order and
//   where it came to rest, from acts alone.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { PrivateGameClient } from "../../../packages/client/src/index.js";
import { writeLighthouseGame } from "../../../packages/simulator/test/fixtures/winnability.js";
import { localWorldSource, privateGameDefinition } from "../local/world-pack.js";
import { durableObjectGameSql, openGameStore } from "../src/private-game-store.js";
import { openPrivateGames } from "../src/private-games.js";

const origin = "https://collapse.example";
const fact = (subject: string, name: string, value: unknown) => ({
  subject,
  fact: name,
  status: "confirmed",
  value,
});
// A cracked pine desk carries an oak chair, the chair a wicker chest, the chest a glass.
const FACTS = [
  fact("beacon.chair", "mass", 6000),
  fact("beacon.chair", "material", "oak"),
  fact("beacon.chest", "mass", 2000),
  fact("beacon.chest", "material", "wicker"),
  fact("beacon.desk", "condition", "cracked"),
  fact("beacon.desk", "mass", 30000),
  fact("beacon.desk", "material", "pine"),
  fact("beacon.glass", "mass", 200),
  fact("beacon.glass", "material", "glass"),
  fact("beacon.hammer", "mass", 3000),
  fact("beacon.hammer", "material", "ash and iron"),
];
const structure = [
  { id: "beacon.desk", part: "post", bears: 50000 },
  { id: "beacon.chair", part: "beam", bears: 10000, restsOn: ["beacon.desk"] },
  { id: "beacon.chest", part: "floor", bears: 1000, restsOn: ["beacon.chair"] },
  { id: "beacon.glass", part: "panel", bears: 1000, restsOn: ["beacon.chest"] },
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

it("tells a client over HTTP what fell, in what order and where it came to rest, from acts alone", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), "private-game-collapse-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  await writeLighthouseGame(directory, { structure }, "cyclic");
  const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
  manifest.facts = FACTS;
  await writeFile(join(directory, "manifest.json"), JSON.stringify(manifest));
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
  const sent: { method: string; path: string; body?: unknown }[] = [];
  const client = new PrivateGameClient(origin, (input, init) => {
    const request = new Request(input as URL, init);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    sent.push({ method: request.method, path: new URL(request.url).pathname, body });
    return fetch(request);
  });

  const ada = await client.start(undefined, { name: "Ada" });
  const game = ada.answer.gameId;
  await client.act(game, ada.token!, { kind: "pickup", objectId: "beacon.hammer" });
  const hit = { kind: "hit", toolId: "beacon.hammer", targetId: "beacon.desk" } as const;
  sent.length = 0;
  // Ada can see the desk she is about to break: she is warned once, and then it goes ahead.
  const warned = await client.act(game, ada.token!, hit);
  expect(warned.refusal).toMatchObject({ code: "would-fall" });
  expect(warned.refusal?.reason).toMatch(/down on you\. Do it again to go ahead\.$/u);
  expect((await client.act(game, ada.token!, hit)).refusal).toBeUndefined();

  const { changes } = await client.thingHistory(game, ada.token!, "beacon.glass");
  const fell = {
    act: "hit",
    how: "collapse",
    from: "standing",
    to: "fallen",
    place: "beacon.hall",
  };
  expect(changes).toEqual([
    expect.objectContaining({ thing: "beacon.desk", how: "blow", from: "cracked", to: "broken" }),
    expect.objectContaining({ thing: "beacon.chair", after: "beacon.desk", ...fell }),
    expect.objectContaining({ thing: "beacon.chest", after: "beacon.chair", ...fell }),
    expect.objectContaining({ thing: "beacon.glass", after: "beacon.chest", ...fell }),
  ]);
  // They came to rest on the ground: nothing standing was under them.
  expect(changes.some((change) => "on" in change)).toBe(false);
  // The client sent the act twice and read the history; it never reported an outcome back.
  expect(sent.map(({ method, body }) => [method, body])).toEqual([
    ["POST", hit],
    ["POST", hit],
    ["GET", undefined],
  ]);
  // Ada's journal keeps the warning, so the repeat goes ahead however the game is resumed.
  const { journal } = await client.journal(game, ada.token!);
  expect(journal.map(({ kind }) => kind).slice(-2)).toEqual(["warned", "action"]);
  // The recap replays the journal, warning and all, to the same fall.
  const recap = await fetch(
    new Request(`${origin}/v1/private-games/${game}/recap?guest=1`, {
      headers: { authorization: `Bearer ${ada.token}` },
    }),
  );
  expect(recap.status).toBe(200);
  const { answers } = (await recap.json()) as {
    answers: { kind: string; refusal?: { code: string } }[];
  };
  expect(answers.slice(-2)).toEqual([
    expect.objectContaining({
      kind: "warned",
      refusal: expect.objectContaining({ code: "would-fall" }),
    }),
    expect.not.objectContaining({ refusal: expect.anything() }),
  ]);
});
