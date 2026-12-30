// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: A private game holds one row per thing, one act writes the same bytes at 128, 1,280,
//  12,800 and 50,000 things, its stored rows are the game its journal replays to, and its looks
//  read the live world its last act left
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { decodeCanonicalNode } from "@clockgrove/application";
import { createWorldState, type WorldEntity } from "@clockgrove/domain";
import {
  type HolderLookup,
  LiveWorld,
  lookAsVisitorOnLiveWorld,
  worldStateFromRows,
} from "@clockgrove/kernel";
import {
  createPrivateGameWorld,
  ELEMENT_TABLE,
  type GameRow,
  POSSESSION_TABLE,
  type PrivateGameDefinition,
  SPREAD_KEY,
  SPREAD_TABLE,
} from "@clockgrove/simulator";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { engineFixture } from "../../../packages/simulator/test/engine-fixture.js";
import { play as playElements } from "../../../packages/simulator/test/fixtures/elements-game.js";
import { loadExpedition } from "../../../packages/simulator/test/fixtures/expedition.js";
import {
  bucket,
  caveSource,
  expeditionSource,
  jug,
  playIn,
} from "../../../packages/simulator/test/fixtures/played-elements.js";
import { writeLighthouseGame } from "../../../packages/simulator/test/fixtures/winnability.js";
import { localWorldSource, privateGameDefinition } from "../local/world-pack.js";
import { type GameSql, openGameStore, type SqlValue } from "../src/private-game-store.js";
import { openPrivateGames } from "../src/private-games.js";

const origin = "https://rows.example";
const HAMMER = "beacon.hammer";
const pickup = { kind: "pickup", objectId: HAMMER };

let directory: string;
let lighthouse: PrivateGameDefinition;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "private-game-rows-"));
  await writeLighthouseGame(directory, { points: [] }, "cyclic");
  lighthouse = (await privateGameDefinition(await localWorldSource(directory)))!.definition;
});
afterAll(() => rm(directory, { recursive: true, force: true }));

/** The lighthouse with things far from the hall added until it holds `size`. */
function grown(size: number): PrivateGameDefinition {
  const { state } = lighthouse;
  const hammer = state.entities.find(({ objectId }) => objectId === HAMMER)!;
  const far = Array.from({ length: size - state.entities.length }, (_, index) => ({
    ...hammer,
    objectId: `far.${String(index).padStart(5, "0")}`,
    spaceId: "beacon.tower",
    pose: { ...hammer.pose, frameId: "beacon.tower" },
  })) as WorldEntity[];
  return {
    ...lighthouse,
    state: createWorldState({ ...state, entities: [...state.entities, ...far] }),
  };
}

/** A game of `definition` over HTTP, its database, and every write its store sends to SQLite. */
async function play(definition: PrivateGameDefinition) {
  const db = new DatabaseSync(":memory:");
  const writes: (readonly [sql: string, ...params: SqlValue[]])[] = [];
  const rowReads: string[] = [];
  const statements = new Map<string, StatementSync>();
  const sql: GameSql = {
    exec: (text) => db.exec(text),
    query(text, ...params) {
      if (!/^\s*SELECT/u.test(text)) writes.push([text, ...params]);
      else if (text.includes("game_rows")) rowReads.push(text);
      let statement = statements.get(text);
      if (!statement) statements.set(text, (statement = db.prepare(text)));
      return statement.all(...params) as Record<string, SqlValue>[];
    },
    transaction: (run) => run(),
  };
  const { tenantId, worldId, timelineId } = definition.state;
  const store = openGameStore(sql, Date.now);
  const { fetch } = openPrivateGames({
    scope: { tenantId, worldId, timelineId },
    spaces: [...new Set(definition.policy.spaceDefinitions.map((space) => space.id))],
    definition,
    worldId,
    telemetry: {} as never,
    store,
    guest: { issuer: `${origin}/private-games`, audience: origin },
    issuers: [],
    keys: {},
    environment: "local",
  }).bind(async () => undefined);
  let headers = {};
  const call = async (route: string, body?: object) => {
    const url = `${origin}/v1/private-games${route}`;
    const sent = body ? { method: "POST", body: JSON.stringify(body) } : {};
    const request = new Request(url, { ...sent, headers });
    const response = await fetch(request);
    expect(response.status).toBe(200);
    return JSON.parse(await response.text());
  };
  const { answer, token } = await call("", {});
  headers = { authorization: `Bearer ${token}` };
  const rows = () =>
    db
      .prepare("SELECT collection, row_key, value FROM game_rows")
      .all()
      .map(
        (row): GameRow => [
          String(row.collection),
          String(row.row_key),
          decodeCanonicalNode(JSON.parse(String(row.value))),
        ],
      );
  return {
    rows,
    rowReads,
    writes,
    guestId: answer.guestId as string,
    journal: () => store.inspectJournal(answer.gameId)!,
    look: () => call(`/${answer.gameId}/look`),
    act: (body: object) => call(`/${answer.gameId}/act`, body),
    control: (name: string) => call(`/${answer.gameId}/${name}`, {}),
  };
}

it("writes one act's own rows, and the same bytes, however many things the game holds", async () => {
  const acts = [];
  for (const size of [128, 1_280, 12_800, 50_000]) {
    const game = await play(grown(size));
    expect(game.rows().filter(([table]) => table === "thing")).toHaveLength(size);
    game.writes.length = 0;
    expect((await game.act(pickup)).refusal).toBeUndefined();
    // An act takes no stored row back in, to check or rebuild it: it only writes its own.
    expect(game.rowReads).toEqual([]);
    const written = game.writes.filter(([text]) => text.includes("game_rows"));
    for (const [, , table, key] of written)
      expect([`thing ${HAMMER}`, `${POSSESSION_TABLE} ${HAMMER}`, "world header"]).toContain(
        `${table} ${key}`,
      );
    expect(written.map(([, , table]) => table)).toContain(POSSESSION_TABLE);
    // Ids and times differ from game to game, never in length.
    acts.push(
      game.writes.map(([text, ...params]) => [text, ...params.map((p) => String(p).length)]),
    );
  }
  for (const act of acts.slice(1)) expect(act).toEqual(acts[0]);
});

it("answers a game's looks from the live world its last act left", async () => {
  const opened = vi.spyOn(LiveWorld.prototype, "fork");
  const moved = vi.spyOn(LiveWorld.prototype, "adopt");
  try {
    const game = await play(grown(1_280));
    await game.look();
    expect(opened).toHaveBeenCalledTimes(1);
    moved.mockClear();
    const first = await game.look();
    expect(await game.look()).toEqual(first);
    expect(moved).not.toHaveBeenCalled();
    await game.act(pickup);
    moved.mockClear();
    const after = await game.look();
    expect(after).not.toEqual(first);
    expect(await game.look()).toEqual(after);
    expect(moved).not.toHaveBeenCalled();
    // Every request so far shared the one world the game's start opened.
    expect(opened).toHaveBeenCalledTimes(1);
  } finally {
    vi.restoreAllMocks();
  }
});

it("keeps the world the journal replays to, through acts and undo", async () => {
  // Private-game replay names destinations. Signpost the same ways for the visitor look.
  const base = grown(128);
  const definition = {
    ...base,
    policy: {
      ...base.policy,
      spaces: base.policy.spaces.map((space) => ({
        ...space,
        exits: space.exits.map((exit) => ({ ...exit, showsDestination: true as const })),
      })),
    },
  };
  const game = await play(definition);
  const world = createPrivateGameWorld(definition, {
    issue: () => ({ gameId: "game", guestId: "guest" }),
  });
  /** Checks the stored rows against the replayed journal, and the look on them against its look. */
  const agrees = () => {
    const rows = game.rows();
    const things = rows.filter(([table]) => table !== POSSESSION_TABLE);
    const held = rows.filter(([table]) => table === POSSESSION_TABLE);
    const { state, possessions, spaceId, senses, look } = world.replay(game.journal());
    expect(worldStateFromRows(things)).toEqual(state);
    expect(held.map(([, objectId, holder]) => ({ objectId, holder }))).toEqual(possessions);
    const holders = new Map(held.map(([, id, holder]) => [id, holder])) as HolderLookup;
    const visitor = { personaId: game.guestId as never, senses: senses! };
    const { policy } = definition;
    expect(
      lookAsVisitorOnLiveWorld(policy, spaceId!, LiveWorld.fromRows(things), holders, visitor),
    ).toEqual(look);
    return held.length;
  };
  expect(agrees()).toBe(0);
  await game.act(pickup);
  expect(agrees()).toBe(1);
  await game.act({ kind: "move", exit: "north" });
  await game.act({ kind: "drop", objectId: HAMMER });
  expect(agrees()).toBe(0);
  await game.control("undo");
  expect(agrees()).toBe(1);
  await game.act({ kind: "drop", objectId: HAMMER });
  expect(agrees()).toBe(0);
});

it("keeps a row for each thing a cave or an expedition moves", async () => {
  const { definition } = await engineFixture();
  const cave = await play(definition);
  cave.writes.length = 0;
  await cave.act({ kind: "pickup", objectId: "cave.key" });
  const written = cave.writes.filter(([text]) => text.includes("game_rows"));
  expect(written.map(([, , table, key]) => `${table} ${key}`)).toContain("thing cave.key");
  const issuer = { issue: () => ({ gameId: "game", guestId: "guest" }) };
  const replayed = createPrivateGameWorld(definition, issuer).resume(issuer, cave.journal());
  expect(new Set(cave.rows())).toEqual(new Set(replayed.gameRows().all()));
  expect(written.length).toBeLessThan(cave.rows().length);

  const expedition = await loadExpedition();
  const session = expedition.bind().start(expedition.issuer);
  const lamp = expedition.policy.game!.expedition!.lightId;
  session.act({ kind: "pickup", objectId: lamp as never });
  expect(session.gameRows().changes()).toContainEqual(
    expect.objectContaining({
      table: "thing",
      key: lamp,
      after: { objectId: lamp, location: "carried" },
    }),
  );
});

it("keeps what the elements make of a thing in that thing's own row", async () => {
  const facts: Parameters<typeof caveSource>[0] = [
    ["jug", "material", "clay"],
    ["jug", "capacity", 4],
    ["jug", "holds", "water"],
    ["jug", "amount", 3],
    ["bucket", "capacity", 2],
  ];
  const cave = await playIn(await caveSource(facts));
  cave.act({ kind: "pickup", objectId: jug });
  const resumed = cave.world.resume(cave.issuer, cave.session.snapshot().journal);
  resumed.act({ kind: "pour", objectId: jug, into: bucket });
  const changes = resumed.gameRows().changes();
  expect(changes.map(({ table, key }) => `${table} ${key}`).sort()).toEqual([
    `thing ${bucket}`,
    `thing ${jug}`,
    "world header",
  ]);
  expect(changes).toContainEqual(
    expect.objectContaining({
      key: bucket,
      after: expect.objectContaining({
        elements: expect.objectContaining({ holds: "water", amount: 2 }),
      }),
    }),
  );
  const [header] = changes.filter(({ table }) => table === "world");
  expect(header!.after).toMatchObject({ elements: { spilled: [{ amount: 1 }] } });
  expect(header!.after).not.toHaveProperty("elements.things");

  const expedition = await playIn(await expeditionSource(facts));
  const rows = [...expedition.session.gameRows().all()];
  expect(rows).toContainEqual([
    "thing",
    jug,
    { objectId: jug, elements: expect.objectContaining({ holds: "water", amount: 3 }) },
  ]);
});

it("keeps what the elements make of an ordinary game's things in rows of their own", async () => {
  const [glass, cistern] = ["beacon.glass", "beacon.cistern"];
  const { act, issuer, journal, session, world } = await playElements([
    ["glass", "material", "clay"],
    ["glass", "capacity", 4],
    ["glass", "holds", "water"],
    ["glass", "amount", 3],
    ["cistern", "material", "tin"],
    ["cistern", "capacity", 2],
  ]);
  act({ kind: "pickup", objectId: glass as never });
  const resumed = world.resume(issuer, journal());
  const pour = { kind: "pour", objectId: glass, into: cistern } as never;
  expect(resumed.act(pour).refusal).toBeUndefined();
  const changed = new Map(
    resumed
      .gameRows()
      .changes()
      .map(({ table, key, after }) => [`${table} ${key}`, after]),
  );
  expect(changed.get(`${ELEMENT_TABLE} ${cistern}`)).toMatchObject({ holds: "water", amount: 2 });
  expect(changed.has(`${ELEMENT_TABLE} ${glass}`)).toBe(true);
  expect(changed.get(`${SPREAD_TABLE} ${SPREAD_KEY}`)).toMatchObject({ spilled: [{ amount: 1 }] });
  // The game played on and one resumed from its journal hold the same rows.
  act(pour);
  const again = world.resume(issuer, journal()).gameRows().all();
  expect(new Set(again)).toEqual(new Set(session.gameRows().all()));
});
