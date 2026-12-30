// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 3
// test-claim: A guest agrees over /mcp to be told of news; the engine's delivery policy keeps their
//   kinds, quiet hours and limit, and their zone and handle stay out of the journal and others' answers.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { writeLighthouseGame } from "../../../packages/simulator/test/fixtures/winnability.js";
import { localWorldSource, privateGameDefinition } from "../local/world-pack.js";
import { handleGuestMcpRequest } from "../src/guest-mcp.js";
import { type GameSql, openGameStore } from "../src/private-game-store.js";
import { openPrivateGames } from "../src/private-games.js";

const WORLD = "https://news.example";
const DAY = 24 * 60 * 60 * 1000;
const ZONE = "Pacific/Chatham";
const HANDLE = "+15550100@any-app.example";
type Body = Record<string, unknown>;

async function serve(onTestFinished: (cleanup: () => Promise<void>) => void, visitors: number) {
  const directory = await mkdtemp(join(tmpdir(), "guest-news-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const win = { kind: "moved", spaceId: "beacon.tower" };
  await writeLighthouseGame(
    directory,
    { points: [], win, visitors: { maximum: visitors } },
    "cyclic",
  );
  const { definition } = (await privateGameDefinition(await localWorldSource(directory)))!;
  const db = new DatabaseSync(":memory:");
  const sql: GameSql = {
    exec: (text) => db.exec(text),
    query: (text, ...params) => db.prepare(text).all(...(params as SQLInputValue[])) as never,
    transaction(run) {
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
  const clock = { now: Date.parse("2027-01-10T00:00:00Z") };
  const store = openGameStore(sql, () => clock.now);
  const { tenantId, worldId, timelineId } = definition.state;
  const { fetch: games } = openPrivateGames({
    scope: { tenantId, worldId, timelineId },
    spaces: [...new Set(definition.policy.spaceDefinitions.map((space) => space.id))],
    definition,
    worldId,
    telemetry: {} as never,
    store,
    guest: { issuer: `${WORLD}/private-games`, audience: WORLD },
    issuers: [],
    keys: {},
    environment: "local",
  }).bind(async () => undefined);
  const client = new Client({ name: "guest", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${WORLD}/mcp`), {
      fetch: async (url, init) =>
        (await handleGuestMcpRequest(new Request(url, init), {
          ownOrigin: WORLD,
          games,
        })) as Response,
    }),
  );
  onTestFinished(() => client.close());
  const call = async (name: string, args: Body) => {
    const { content } = await client.callTool({ name, arguments: args });
    // biome-ignore lint/suspicious/noExplicitAny: each answer is asserted whole or by field.
    return JSON.parse((content as { text: string }[])[0]!.text) as any;
  };
  return { call, store, clock, db };
}

const dump = (db: DatabaseSync, table: string) =>
  JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all());

it("keeps one agreement per visitor and decides every signal by it", async ({ onTestFinished }) => {
  const { call, store, clock, db } = await serve(onTestFinished, 2);
  const ada = await call("start_game", { name: "Ada" });
  const mine = { gameId: ada.gameId, token: ada.token };
  const { invitation } = await call("invite", mine);
  const bo = await call("join_game", { invitation, name: "Bo" });
  const his = { gameId: bo.gameId, token: bo.token };
  const signal = (who: typeof ada, kind: "letter" | "visitor", event: string) => {
    const { status, reason, disposition, handle } = store.signal(
      ada.gameId,
      who.answer.guestId,
      kind,
      event,
    );
    return [status, reason, disposition, handle];
  };

  // Off until she turns it on, and the world says which kinds it has.
  const off = await call("news", mine);
  expect({ ...off, offered: off.offered.map(({ kind }: { kind: string }) => kind) }).toEqual({
    on: false,
    kinds: [],
    timeZone: null,
    quietHours: null,
    limit: 14,
    handle: null,
    used: 0,
    offered: ["letter", "speech", "visitor", "act", "outcome"],
  });
  expect(signal(ada, "letter", "before")).toEqual([
    "rejected",
    "consent_required",
    "recorded",
    null,
  ]);
  const refused = async (change: Body) => (await call("news", { ...mine, ...change })).reason;
  expect(await refused({ on: true })).toBe("Choose at least one kind of news.");
  expect(await refused({ kinds: ["turn"] })).toBe(
    "This world offers these kinds of news: letter, speech, visitor, act, outcome.",
  );
  const quietHours = { startMinute: 1320, endMinute: 420 };
  expect(await refused({ quietHours })).toBe("Quiet hours need your time zone.");
  expect(await refused({ timeZone: "Moon/Base" })).toContain("not a time zone");

  const agreed = { on: true, kinds: ["letter"], timeZone: ZONE, quietHours, limit: 2 };
  expect(await call("news", { ...mine, ...agreed, handle: HANDLE })).toMatchObject({
    ...agreed,
    handle: HANDLE,
    used: 0,
  });

  // Chatham is UTC+13:45 in January: 08:14 UTC is 21:59 there, and 08:15 UTC is 22:00.
  clock.now = Date.parse("2027-01-10T08:14:00Z");
  expect(signal(ada, "letter", "one")).toEqual(["approved", "allowed", "recorded", HANDLE]);
  expect(signal(ada, "letter", "one")).toEqual(["approved", "allowed", "deduplicated", HANDLE]);
  expect(signal(ada, "visitor", "unchosen")[1]).toBe("consent_required");
  clock.now = Date.parse("2027-01-10T08:15:00Z");
  expect(signal(ada, "letter", "two")).toEqual(["delayed", "quiet_hours", "recorded", null]);
  // Quiet hours end at 07:00 there, 17:15 UTC.
  clock.now = Date.parse("2027-01-10T17:14:00Z");
  expect(signal(ada, "letter", "two")[0]).toBe("delayed");
  // Both units are spent or held, so the limit cannot drop below them, and nothing else changes.
  expect(await refused({ limit: 1, handle: "elsewhere" })).toContain(
    "already sent or is holding 2",
  );
  expect(await call("news", mine)).toMatchObject({ limit: 2, handle: HANDLE });
  // A handle is screened as any other text is: a card number is refused and never kept.
  expect(
    await call("news", { ...mine, handle: "+4111111111111111@any-app.example" }),
  ).toMatchObject({ error: "sensitive-text", category: "payment-card" });
  // Sending the same choices again changes nothing, so what waits still goes out.
  await call("news", { ...mine, ...agreed });
  clock.now = Date.parse("2027-01-10T17:15:00Z");
  expect(signal(ada, "letter", "two")).toEqual(["approved", "allowed", "recorded", HANDLE]);
  expect(signal(ada, "letter", "three")[1]).toBe("budget_exhausted");
  expect((await call("news", mine)).used).toBe(2);
  // Turning off and on again never starts the count over.
  await call("news", { ...mine, on: false });
  expect(signal(ada, "letter", "four")[1]).toBe("consent_required");
  await call("news", { ...mine, on: true });
  expect(signal(ada, "letter", "four")[1]).toBe("budget_exhausted");

  // Ada plays on. Her zone and handle are in her own agreement and nowhere else.
  await call("act", { ...mine, action: { kind: "say", text: "Good night." } });
  const others = [];
  for (const [tool, args] of [
    ["news", {}],
    ["look", {}],
    ["recap", {}],
    ["wait_for_perceptions", { after: 0 }],
    ["why", {}],
    ["act", { action: { kind: "wait" } }],
  ] as const)
    others.push(await call(tool, { ...his, ...args }));
  expect(others[0]).toMatchObject({ on: false, timeZone: null, handle: null, used: 0 });
  expect(JSON.stringify(others)).toContain("Good night.");
  const journal = JSON.stringify(store.inspectJournal(ada.gameId));
  expect(journal).toContain("Good night.");
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
    name: string;
  }[];
  for (const planted of [ZONE, HANDLE]) {
    expect(JSON.stringify(others)).not.toContain(planted);
    expect(journal).not.toContain(planted);
    expect(
      tables.map(({ name }) => name).filter((name) => dump(db, name).includes(planted)),
    ).toEqual(["game_news"]);
  }

  // What waits was agreed to under his earlier choices: opting out and back in refuses it for good.
  const choices = { on: true, kinds: ["visitor"], timeZone: ZONE, quietHours, handle: "first" };
  await call("news", { ...his, ...choices });
  clock.now = Date.parse("2027-01-11T08:15:00Z");
  expect(signal(bo, "visitor", "held")).toEqual(["delayed", "quiet_hours", "recorded", null]);
  await call("news", { ...his, on: false });
  await call("news", { ...his, on: true, handle: "second" });
  clock.now = Date.parse("2027-01-11T17:15:00Z");
  expect(signal(bo, "visitor", "held")).toEqual(["rejected", "consent_changed", "recorded", null]);
  expect(signal(bo, "visitor", "held")[2]).toBe("deduplicated");
  expect((await call("news", his)).used).toBe(0);

  // A visitor who leaves takes theirs along; the game's end takes the rest.
  expect(signal(bo, "visitor", "five")[0]).toBe("approved");
  await call("leave_game", his);
  const viewers = (table: string) => db.prepare(`SELECT DISTINCT viewer FROM ${table}`).all();
  for (const table of ["game_news", "game_news_signals"])
    expect(viewers(table)).toEqual([{ viewer: ada.answer.guestId }]);
  clock.now += 15 * DAY;
  expect((await call("news", mine)).error).toBe("unknown-game");
  for (const table of ["game_news", "game_news_signals"]) expect(viewers(table)).toEqual([]);
});

it("offers no news where nothing happens while the player is away", async ({ onTestFinished }) => {
  const { call } = await serve(onTestFinished, 1);
  const { gameId, token } = await call("start_game", {});
  expect((await call("news", { gameId, token })).offered).toEqual([]);
  expect(await call("news", { gameId, token, on: true, kinds: ["letter"] })).toMatchObject({
    error: "news-refused",
    reason: "Nothing happens in this game while you are away, so it has no news to send.",
  });
});
