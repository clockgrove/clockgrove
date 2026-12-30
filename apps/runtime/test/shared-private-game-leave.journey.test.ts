// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 1.5
// test-claim: In a shared private game a visitor leaves and what they held lies where they stood,
//   the earliest present joiner then invites and removes, a removed visitor's token is answered as
//   a stranger's, the last visitor cannot leave, and a visitor calls back at the entry, only there,
//   a thing another holds, whose feed says it left them.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { decodePrivateGamePerceptions } from "../../../packages/client/src/private-games.js";
import { writeLighthouseGame } from "../../../packages/simulator/test/fixtures/winnability.js";
import { localWorldSource, privateGameDefinition } from "../local/world-pack.js";
import { durableObjectGameSql, openGameStore } from "../src/private-game-store.js";
import { openPrivateGames, visitorAt } from "../src/private-games.js";

const origin = "https://shared.example";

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

/**
 * A world serving the lighthouse game for three visitors, and Ada's game with Bo and Cal in it.
 * `rollBack` steps the store's clock back that many milliseconds before Cal joins.
 */
async function threeVisitors(onTestFinished: (cleanup: () => Promise<void>) => void, rollBack = 0) {
  const directory = await mkdtemp(join(tmpdir(), "shared-private-game-leave-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const game = { points: [], win: { kind: "moved", spaceId: "beacon.tower" } };
  await writeLighthouseGame(directory, { ...game, visitors: { maximum: 3 } }, "cyclic");
  const { definition } = (await privateGameDefinition(await localWorldSource(directory)))!;
  let skew = 0;
  const store = openGameStore(durableObjectGameSql(storage()), () => Date.now() + skew);
  const { tenantId, worldId, timelineId } = definition.state;
  const games = openPrivateGames({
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
  });
  const { fetch } = games.bind(async () => undefined);
  const call = async (route: string, token?: string, body?: object) => {
    const response = await fetch(
      new Request(`${origin}/v1/private-games${route}`, {
        method: body ? "POST" : "GET",
        ...(token && { headers: { authorization: `Bearer ${token}` } }),
        ...(body && { body: JSON.stringify(body) }),
      }),
    );
    return { status: response.status, body: JSON.parse(await response.text()) };
  };
  const ada = (await call("", undefined, { name: "Ada" })).body;
  const id = `/${ada.answer.gameId}`;
  const enter = async (name: string) => {
    const { invitation } = (await call(`${id}/invitations`, ada.token, {})).body;
    return (await call("/join", undefined, { invitation, name })).body;
  };
  const bo = await enter("Bo");
  skew = -rollBack;
  const cal = await enter("Cal");
  return { call, id, ada, bo, cal };
}

const hammer = { kind: "pickup", objectId: "beacon.hammer" };
const north = { kind: "move", exit: "north" };
const south = { kind: "move", exit: "south" };
const unknownGame = { status: 404, body: { error: "unknown-game" } };
const notInvited = {
  status: 404,
  body: { error: "unknown-game", reason: "You are not playing a game with that id." },
};
const notLeading = {
  status: 403,
  body: { error: "not-starter", reason: "Only the visitor who leads this game can do that." },
};
const things = (answer: { look: { entities: { name: string }[] } }) =>
  answer.look.entities.map(({ name }) => name);

it("lets a visitor leave: what they held lies where they stood, the game goes on and whoever joined first leads", async ({
  onTestFinished,
}) => {
  const { call, id, ada, bo, cal } = await threeVisitors(onTestFinished);
  // The starter is the only one who invites and removes while present.
  expect(await call(`${id}/invitations`, bo.token, {})).toEqual(notLeading);
  expect(await call(`${id}/remove`, bo.token, { personId: "visitor-person-3" })).toEqual(
    notLeading,
  );
  expect((await call(`${id}/act`, ada.token, hammer)).body.inventory).toEqual([
    expect.objectContaining({ name: "Hammer" }),
  ]);
  expect((await call(`${id}/act`, ada.token, north)).body.look.name).toBe("Chart gallery");
  expect(await call(`${id}/leave`, ada.token, {})).toEqual({ status: 200, body: { left: true } });

  // Ada's token reaches the game no more; the Hammer lies where she stood.
  expect(await call(`${id}/act`, ada.token, south)).toEqual(unknownGame);
  expect(await call(`${id}/leave`, ada.token, {})).toEqual(unknownGame);
  const gallery = (await call(`${id}/act`, cal.token, north)).body;
  expect(things(gallery)).toContain("Hammer");
  expect((await call(`${id}/act`, cal.token, hammer)).body.refusal).toBeUndefined();

  // Bo joined first, so Bo now invites and removes; Cal does neither.
  expect(await call(`${id}/invitations`, cal.token, {})).toEqual(notLeading);
  // Ada's guest id never joins again; the invitation she was refused still seats Dee.
  const { invitation } = (await call(`${id}/invitations`, bo.token, {})).body;
  expect(await call("/join", ada.token, { invitation })).toMatchObject({
    status: 403,
    body: { error: "invitation-refused" },
  });
  const dee = (await call("/join", undefined, { invitation, name: "Dee" })).body;
  expect(dee.answer.gameId).toBe(id.slice(1));
  expect(await call(`${id}/invitations`, bo.token, {})).toMatchObject({
    status: 409,
    body: { error: "game-full" },
  });

  // The last one present cannot leave: the game needs someone in it.
  expect(await call(`${id}/remove`, bo.token, { personId: "visitor-person-1" })).toMatchObject({
    status: 404,
    body: { error: "unknown-visitor" },
  });
  expect(await call(`${id}/remove`, bo.token, { personId: "visitor-person-3" })).toEqual({
    status: 200,
    body: { removed: true },
  });
  expect(await call(`${id}/remove`, bo.token, { personId: "visitor-person-4" })).toEqual({
    status: 200,
    body: { removed: true },
  });
  expect(await call(`${id}/leave`, bo.token, {})).toMatchObject({
    status: 409,
    body: { error: "last-visitor" },
  });
  expect((await call(`${id}/act`, bo.token, { kind: "listen" })).status).toBe(200);
});

it("passes the lead by join order even when the clock steps back between joins", async ({
  onTestFinished,
}) => {
  const { call, id, ada, bo, cal } = await threeVisitors(onTestFinished, 2000);
  expect(await call(`${id}/leave`, ada.token, {})).toEqual({ status: 200, body: { left: true } });
  expect(await call(`${id}/invitations`, cal.token, {})).toEqual(notLeading);
  expect((await call(`${id}/invitations`, bo.token, {})).status).toBe(200);
  expect(await call(`${id}/remove`, bo.token, { personId: "visitor-person-3" })).toEqual({
    status: 200,
    body: { removed: true },
  });
});

it("finds every visitor the journal numbers, past the thousandth", () => {
  const journal = [
    { kind: "started", guestId: "guest-1" },
    ...Array.from({ length: 1000 }, (_, index) => ({
      kind: "joined",
      guestId: `guest-${index + 2}`,
    })),
  ] as never[];
  expect(visitorAt(journal, "visitor-person-1000")).toBe("guest-1000");
  expect(visitorAt(journal, "visitor-person-1001")).toBe("guest-1001");
  expect(visitorAt(journal, "visitor-person-1002")).toBeUndefined();
  expect(visitorAt(journal, "visitor-person-01")).toBeUndefined();
  expect(visitorAt(journal, "visitor-person-99999999999999999999")).toBeUndefined();
});

it("lets the visitor who leads remove another, whose token then stops working, and what they held lies where they stood", async ({
  onTestFinished,
}) => {
  const { call, id, ada, bo, cal } = await threeVisitors(onTestFinished);
  await call(`${id}/act`, bo.token, hammer);
  await call(`${id}/act`, bo.token, north);
  expect(await call(`${id}/remove`, ada.token, { personId: "visitor-person-2" })).toEqual({
    status: 200,
    body: { removed: true },
  });
  // Bo's token is answered as a stranger's, one who plays another game of this world.
  const stranger = (await call("", undefined, { name: "Eve" })).body.token;
  for (const route of ["/look", "/perceptions", "/journal", "/hint"])
    expect(await call(`${id}${route}`, bo.token)).toEqual(await call(`${id}${route}`, stranger));
  expect(await call(`${id}/act`, bo.token, south)).toEqual(unknownGame);
  expect(await call(`${id}/act`, stranger, south)).toEqual(unknownGame);
  expect(await call(`${id}/invitations`, bo.token, {})).toEqual(notInvited);
  expect(things((await call(`${id}/act`, cal.token, north)).body)).toContain("Hammer");
  // A removed visitor's handle names nobody now.
  expect(await call(`${id}/remove`, ada.token, { personId: "visitor-person-2" })).toMatchObject({
    status: 404,
    body: { error: "unknown-visitor" },
  });
  expect(await call(`${id}/remove`, ada.token, { guestId: "visitor-person-3" })).toEqual({
    status: 400,
    body: { error: "invalid-body" },
  });
});

it("calls back at the entry a thing another visitor holds, telling its holder, and refuses anywhere else", async ({
  onTestFinished,
}) => {
  const { call, id, ada, bo } = await threeVisitors(onTestFinished);
  const recall = { kind: "recall", objectId: "beacon.hammer" };
  await call(`${id}/act`, bo.token, hammer);
  await call(`${id}/act`, bo.token, north);
  await call(`${id}/act`, ada.token, north);
  expect((await call(`${id}/act`, ada.token, recall)).body.refusal).toEqual({
    code: "not-at-entry",
    reason: "You can call things back only at the Lighthouse hall.",
  });
  await call(`${id}/act`, ada.token, south);
  const back = (await call(`${id}/act`, ada.token, recall)).body;
  expect(back.refusal).toBeUndefined();
  expect(things(back)).toContain("Hammer");
  expect((await call(id, bo.token)).body.inventory).toEqual([]);
  const feed = decodePrivateGamePerceptions(
    (await call(`${id}/perceptions`, bo.token)).body,
  ).perceptions;
  expect(feed.at(-1)?.perception).toEqual({
    kind: "recalled",
    text: "The Hammer left you: Ada called it back.",
  });
});
