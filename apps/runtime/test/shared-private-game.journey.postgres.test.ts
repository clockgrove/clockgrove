// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: On a running local world, a starter invites and named guests join once by invitation,
//   refused alike otherwise, and each visitor plays and reads only their own share of one game.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { PrivateGameClient } from "../../../packages/client/src/index.js";
import { writeLighthouseGame } from "../../../packages/simulator/test/fixtures/winnability.js";
import { serve } from "./private-game-http.js";

const tower = { points: [], win: { kind: "moved", spaceId: "beacon.tower" } };
const north = { kind: "move", exit: "north" } as const;
const hammer = { kind: "pickup", objectId: "beacon.hammer" } as const;
const refusedInvitation =
  '{"error":"invitation-refused","reason":"This invitation can\'t be used."}';
const HOUR = 60 * 60 * 1000;

async function pack(game: object) {
  const directory = await mkdtemp(join(tmpdir(), "shared-private-game-"));
  await writeLighthouseGame(directory, game, "cyclic");
  return directory;
}

/** One raw request, so refusal bodies compare byte for byte. */
async function send(origin: string, path: string, token?: string, body?: object) {
  const response = await fetch(`${origin}/v1/private-games${path}`, {
    method: body ? "POST" : "GET",
    ...(token && { headers: { authorization: `Bearer ${token}` } }),
    ...(body && { body: JSON.stringify(body) }),
  });
  return { status: response.status, text: await response.text() };
}

it("lets a starter invite, a named guest join once, and each visitor play and read only their own game", async ({
  onTestFinished,
}) => {
  const directory = await pack({ ...tower, visitors: { maximum: 2 } });
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  let shift = 0;
  await serve(
    directory,
    async ({ origin, owner }) => {
      const client = new PrivateGameClient(origin);
      const post = (path: string, token?: string, body: object = {}) =>
        send(origin, path, token, body);
      const listed = async () => (await send(origin, "", owner.credential)).text;

      // Entry 4: names; a place, a thing or the other visitor's name is taken.
      expect(await post("", undefined, { name: "Lighthouse hall" })).toEqual({
        status: 400,
        text: '{"error":"name-taken","reason":"That name is already used in this game."}',
      });
      const ada = await client.start(undefined, { name: " Ada " });
      const id = ada.answer.gameId;
      const a = [id, ada.token!] as const;

      // Entry 2: the starter invites and withdraws an unused invitation.
      const first = await client.invite(...a);
      expect(Date.parse(first.expiresAt) - Date.now()).toBeGreaterThan(23 * HOUR);
      expect(await client.withdrawInvitation(...a, first.invitation)).toEqual({ withdrawn: true });
      expect(
        await post(`/${id}/invitations/withdraw`, ada.token, { invitation: first.invitation }),
      ).toEqual({
        status: 404,
        text: '{"error":"unknown-invitation","reason":"That invitation is not waiting to be used."}',
      });

      // Entry 3: an expired invitation, a withdrawn one and an unknown one are refused alike.
      const late = await client.invite(...a);
      shift = 25 * HOUR;
      const refusals = [late.invitation, first.invitation, "no-such-invitation"];
      for (const invitation of refusals)
        expect(await post("/join", undefined, { invitation })).toEqual({
          status: 403,
          text: refusedInvitation,
        });

      const { invitation } = await client.invite(...a);
      for (const name of ["hammer", "ADA"])
        expect(await post("/join", undefined, { invitation, name })).toEqual({
          status: 400,
          text: '{"error":"name-taken","reason":"That name is already used in this game."}',
        });
      const bo = await client.join(invitation, undefined, { name: "Bo" });
      const b = [id, bo.token!] as const;
      expect(bo.token).not.toBe(ada.token);
      expect(bo.identity.issuer).toBe(ada.identity.issuer);
      expect(bo.answer).toMatchObject({ gameId: id, turn: 0, inventory: [] });
      expect(bo.answer.look).toMatchObject({
        name: "Lighthouse hall",
        exits: [{ name: "north" }, { name: "east" }],
      });
      expect(await post("/join", undefined, { invitation })).toEqual({
        status: 403,
        text: refusedInvitation,
      });
      expect(await post("/join", ada.token, { invitation })).toEqual({
        status: 403,
        text: refusedInvitation,
      });

      // Entry 2: only the starter invites, and a full game has no seat to offer.
      expect(await post(`/${id}/invitations`, bo.token)).toEqual({
        status: 403,
        text: '{"error":"not-starter","reason":"Only the visitor who leads this game can do that."}',
      });
      expect(await post(`/${id}/invitations`, ada.token)).toEqual({
        status: 409,
        text: '{"error":"game-full","reason":"This game has no room for another visitor."}',
      });

      // Entry 9: both reach for the hammer at once; each is answered, the later told why.
      const [mine, theirs] = await Promise.all([
        client.act(...a, hammer),
        client.act(...b, hammer),
      ]);
      const [taker, other] = mine.refusal ? ["Bo", theirs] : ["Ada", mine];
      const loser = mine.refusal ? mine : theirs;
      expect(other.inventory.map(({ name }) => name)).toEqual(["Hammer"]);
      expect(loser.refusal?.reason).toBe(
        `Since you last looked, ${taker} took the Hammer. That object is not available at that location.`,
      );
      // Two different acts at once are both applied, each once.
      const [listened, moved] = await Promise.all([
        client.act(...a, { kind: "listen" }),
        client.act(...b, north),
      ]);
      expect([listened.refusal, moved.look]).toMatchObject([undefined, { name: "Chart gallery" }]);
      const journal = async ([game, token]: readonly [string, string]) =>
        (await client.journal(game, token)).journal;
      const bos = await journal(b);
      const adas = await journal(a);
      expect(bos).toContainEqual(expect.objectContaining({ kind: "joined", name: "Bo" }));
      const acts = (entries: typeof bos) =>
        entries.flatMap((entry) => (entry.kind === "action" ? [entry.action.kind] : []));
      expect(acts(adas)).toEqual(taker === "Ada" ? ["pickup", "listen"] : ["listen"]);
      expect(acts(bos)).toEqual(taker === "Bo" ? ["pickup", "move"] : ["move"]);

      // Entry 7: what only Bo saw is in his reads and nowhere in Ada's; turns are each one's own.
      // The gallery as only someone standing in it sees it.
      const marker = "A brass rail holds old charts flat against the sea breeze.";
      const reads = async ([game, token]: readonly [string, string], position: number) =>
        JSON.stringify([
          await client.current(game, token),
          (await send(origin, `/${game}/look`, token)).text,
          (await send(origin, `/${game}/recap?guest=1`, token)).text,
          await journal([game, token]),
          await client.whyEvent(game, token, position),
          await client.why(game, token),
          await client.perceptions(game, token),
        ]);
      expect(await reads(b, bos.length)).toContain(marker);
      expect(await reads(a, adas.length)).not.toContain(marker);
      expect((await client.current(...b)).turn).toBe(taker === "Bo" ? 2 : 1);
      expect((await client.current(...a)).turn).toBe(taker === "Ada" ? 2 : 1);

      // Entry 11: once someone joined, undo and restart are refused and record nothing.
      const shared = {
        code: "shared-game",
        reason: "Undo and starting over end once someone joins the game.",
      };
      expect((await client.undo(...a)).refusal).toMatchObject(shared);
      expect((await client.restart(...b)).refusal).toMatchObject(shared);
      expect(await journal(b)).toHaveLength(bos.length);

      // Entry 12: a member's request keeps the game alive; a join adds no game to the count.
      const before = JSON.parse(await listed());
      expect(before.games.map(({ gameId }: { gameId: string }) => gameId)).toEqual([id]);
      shift += HOUR;
      await post(`/${id}/invitations`, ada.token);
      const after = JSON.parse(await listed()).games[0].lastActiveAtMs;
      expect(after - before.games[0].lastActiveAtMs).toBeGreaterThanOrEqual(HOUR);
      shift += HOUR;
      await client.current(...b);
      expect(JSON.parse(await listed()).games[0].lastActiveAtMs - after).toBeGreaterThanOrEqual(
        HOUR,
      );

      // Entry 2: a won game invites nobody.
      const solo = await client.start();
      const s = [solo.answer.gameId, solo.token!] as const;
      await client.act(...s, north);
      expect((await client.act(...s, { kind: "move", exit: "up" })).outcome).toBe("won");
      expect(await post(`/${s[0]}/invitations`, solo.token)).toEqual({
        status: 409,
        text: '{"error":"game-finished","reason":"This game is over."}',
      });
    },
    () => Date.now() + shift,
  );

  // Entry 2: a one-visitor pack invites nobody.
  const single = await pack(tower);
  onTestFinished(() => rm(single, { recursive: true, force: true }));
  await serve(single, async ({ origin }) => {
    const { answer, token } = await new PrivateGameClient(origin).start(undefined, { name: "Ada" });
    expect(await send(origin, `/${answer.gameId}/invitations`, token, {})).toEqual({
      status: 409,
      text: '{"error":"single-visitor","reason":"This game is for one visitor."}',
    });
  });
});
