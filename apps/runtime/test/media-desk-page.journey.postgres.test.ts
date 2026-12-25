// test-tier: 0
// test-seconds: 10
// test-claim: A guest tool gives a player a link to the media desk's one-time upload page that
//   works once, only for them, and runs out; once the desk passes the file the player brings it
//   into the world from their app, which can tell it is ready, and a refusal comes back with the
//   desk's reason, while another player gets nothing.

// Issue 1933: a player whose app can't send a file asks a guest tool for a link to the desk's
// one-time upload page. The link works once, only for that player, and runs out. Once the desk
// passes the file, the player brings it into the world from their app, which can tell it is ready;
// a refusal comes back with the desk's reason. Real dev:world: PostgreSQL, workerd, HTTP and /mcp;
// the desk is a loopback stand-in that keeps a page upload's answer and gives it only to an answer
// request the world signed for that ticket's world and sender, as the desk does (the desk's own
// page, intake and answer check are proved in apps/media-desk/test/upload-page.journey.test.ts).
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { decodeJwt, exportJWK, generateKeyPair, type JWK, jwtVerify, SignJWT } from "jose";
import { expect, it, onTestFinished } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import { type LocalDatabaseFixture, type LocalWorldReady, runLocalWorld } from "../local/world.js";
import { eventClient } from "./guest-shared-world.js";

const LIGHTHOUSE = path.resolve(
  import.meta.dirname,
  "../../../examples/world-packs/shared-lighthouse",
);
const VISITORS = "policies/visitors.json";
// The desk's fixed sentence (apps/media-desk/docs/media-desk.md, Refusals), as a literal.
const PERSONAL_TEXT =
  "This photo shows readable personal details, so it was deleted and nothing was kept.";
const NOT_CHECKED =
  "It couldn't be checked just now, so nothing was kept. Carry on playing, and try again later.";

/** The shared lighthouse, whose visitors may bring two photographs each and three in all. */
async function lighthouse(): Promise<string> {
  const pack = await mkdtemp(path.join(tmpdir(), "media-page-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  await cp(LIGHTHOUSE, pack, { recursive: true });
  const file = path.join(pack, "resources", VISITORS);
  const policy = decodeResource(await readFile(file), VISITORS) as Record<string, unknown>;
  const bytes = encodeResource({
    ...policy,
    bringing: {
      level: "full",
      photograph: { becomes: "a print", needsLight: true, perVisitor: 2, worldTotal: 3 },
    },
  });
  await writeFile(file, bytes);
  const manifest = JSON.parse(await readFile(path.join(pack, "manifest.json"), "utf8"));
  manifest.policies.find((entry: { path: string }) => entry.path === VISITORS).sha256 = createHash(
    "sha256",
  )
    .update(bytes)
    .digest("hex");
  await writeFile(path.join(pack, "manifest.json"), JSON.stringify(manifest));
  return pack;
}

const keys = async () => {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { extractable: true });
  const { kty, crv, x, d } = (await exportJWK(privateKey)) as JWK;
  return { publicKey, privateKey, privateJwk: { kty, crv, x, d }, publicJwk: { kty, crv, x } };
};

type Body = Record<string, unknown>;

it("gives a player a once-only page link that runs out, and lets only that player bring the passed file into the world from their app, or hear the desk's refusal", async () => {
  const world = await keys();
  const desk = await keys();
  const pack = await lighthouse();
  const games = await mkdtemp(path.join(tmpdir(), "media-page-games-"));
  onTestFinished(() => rm(games, { recursive: true, force: true }));

  // The stand-in desk: it takes a page upload on a ticket the world signed, once, and keeps its
  // answer under the ticket, for the ticket's world and sender only.
  const used = new Set<string>();
  const answers = new Map<string, { world: string; sender: string; answer: Body }>();
  const asked: Body[] = [];
  const gone: unknown[] = [];
  let issuer = "";
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const answer = (status: number, body: Body) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const token = request.headers.authorization?.replace(/^Bearer /u, "") ?? "";
    const signed = async (typ: string) =>
      (
        await jwtVerify(token, world.publicKey, {
          typ,
          audience: "clockgrove-media-desk",
          issuer,
          requiredClaims: ["sub", "iat", "exp", "jti"],
        })
      ).payload;
    try {
      if (request.url === "/upload/answer") {
        const payload = await signed("media-answer+jwt");
        if (used.has(String(payload.jti))) return answer(401, { error: "invalid-request" });
        used.add(String(payload.jti));
        asked.push(payload);
        const kept = answers.get(String(payload.ticket));
        const theirs =
          kept !== undefined && kept.world === payload.iss && kept.sender === payload.sub;
        return answer(200, {
          item: payload.ticket,
          ...(theirs ? kept.answer : { status: "waiting" }),
        });
      }
      if (request.url === "/erase") {
        gone.push((await signed("media-erase+jwt")).item);
        return answer(200, { erased: true });
      }
      const payload = await signed("media-ticket+jwt");
      if (request.url !== "/upload/intake" || used.has(String(payload.jti)))
        return answer(401, { error: "media-refused", category: "ticket" });
      used.add(String(payload.jti));
      const keep = (body: Body) =>
        answers.set(String(payload.jti), {
          world: String(payload.iss),
          sender: String(payload.sub),
          answer: body,
        });
      if (Buffer.concat(chunks).includes("personal")) {
        const refusal = { category: "personal-text", reason: PERSONAL_TEXT };
        keep({ status: "refused", ...refusal });
        return answer(422, { error: "media-refused", ...refusal });
      }
      const item = String(payload.jti);
      const receipt = await new SignJWT({
        item,
        kind: payload.kind,
        keep: payload.keep,
        words: "A lamp.",
      })
        .setProtectedHeader({ alg: "EdDSA", typ: "media-receipt+jwt" })
        .setIssuer("clockgrove-media-desk")
        .setAudience(issuer)
        .setSubject(String(payload.sub))
        .setIssuedAt()
        .setExpirationTime("7d")
        .sign(desk.privateKey);
      keep({ status: "passed", receipt });
      answer(200, { status: "passed", item });
    } catch {
      answer(401, { error: "invalid-request" });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const deskUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const stop = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<LocalWorldReady>();
    const running = runLocalWorld(
      {
        database: { fixture, mode: "provision" },
        pack,
        port: 0,
        sessionMs: 5 * 60_000,
        privateGameDirectory: games,
        mediaDesk: {
          desk: { url: deskUrl, publicKey: desk.publicJwk },
          signingKey: world.privateJwk,
        },
      },
      ready.resolve,
      stop.promise,
    );
    onTestFinished(async () => {
      stop.resolve();
      await running;
    });
    const live = await Promise.race([ready.promise, running]);
    if (!live) throw new Error("dev:world stopped before ready");
    // The local world signs under one name, over /mcp as over HTTP.
    issuer = `clockgrove-local#world-${createHash("sha256").update(`${live.scope.tenantId}\0${live.scope.worldId}`).digest("hex")}`;

    // The player is in an app that speaks only /mcp; the member is someone else in the world.
    const { client } = eventClient("media-page-guest");
    await client.connect(new StreamableHTTPClientTransport(new URL(`${live.origin}/mcp`)));
    onTestFinished(() => client.close());
    const tool = async (name: string, args: Body) => {
      const result = await client.callTool({ name, arguments: args });
      const { text } = (result.content as { text: string }[])[0]!;
      return { error: result.isError === true, value: JSON.parse(text) as Body };
    };
    const token = String((await tool("shared_join", {})).value.token);
    const collect = (credential: string, ticketId: string) =>
      fetch(new URL("/v1/runtime/media/collect", live.origin), {
        method: "POST",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
        body: JSON.stringify({ version: 1, ...live.scope, ticketId }),
      }).then(async (response) => ({ status: response.status, body: await response.json() }));
    const upload = async (pageUrl: string, text = "a photo") =>
      (
        await fetch(`${deskUrl}/upload/intake`, {
          method: "POST",
          headers: { authorization: `Bearer ${new URL(pageUrl).hash.slice(1)}` },
          body: text,
        })
      ).json() as Promise<Body>;

    // No link before a yes to the notice; the yes comes with the first link.
    const notice = (await tool("shared_media", { token })).value.notice as { version: string };
    const refused = await tool("shared_media_page", { token, kind: "photo" });
    expect(refused).toMatchObject({ error: true, value: { error: "media_consent_needed" } });
    const page = await tool("shared_media_page", { token, kind: "photo", agree: notice.version });
    expect(page.error).toBe(false);
    const { ticketId, pageUrl } = page.value as { ticketId: string; pageUrl: string };
    expect(page.value).toEqual({ ticketId, pageUrl, expiresInS: 600 });

    // The link is the desk's page, its ticket in the fragment: one file, this player, 600 s.
    expect(pageUrl.startsWith(`${deskUrl}/upload#`)).toBe(true);
    const claims = decodeJwt(new URL(pageUrl).hash.slice(1));
    expect(claims).toMatchObject({ iss: issuer, aud: "clockgrove-media-desk", kind: "photo" });
    expect(claims.jti).toBe(ticketId);
    expect(claims.exp! - claims.iat!).toBe(600);
    const player = String(claims.sub);
    expect(player).not.toBe(live.player.principalId);

    // Not sent yet: the app is told it is still being checked.
    const checking = { ticketId, kind: "photo", state: "checking" };
    expect(await tool("shared_media_bring", { token, ticketId })).toEqual({
      error: false,
      value: { ticket: checking },
    });
    // The world asked the desk with a request it signed for this player and ticket, for 300 s.
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ iss: issuer, sub: player, ticket: ticketId });
    expect(Number(asked[0]!.exp) - Number(asked[0]!.iat)).toBe(300);

    // Sent through the page and passed; the link works once.
    expect(await upload(pageUrl)).toMatchObject({ status: "passed" });
    expect(await upload(pageUrl)).toEqual({ error: "media-refused", category: "ticket" });

    // Another player gets nothing, and the world never asks the desk for them.
    expect(await collect(live.player.credential, ticketId)).toEqual({
      status: 404,
      body: { error: "media_ticket_not_found" },
    });
    expect(asked).toHaveLength(1);

    // The player brings it in from their app, which can tell that it is ready; asking again
    // answers the same and keeps one item.
    const brought = (await tool("shared_media_bring", { token, ticketId })).value;
    const item = (brought.ticket as { item: string }).item;
    expect(brought).toEqual({
      ticket: { ticketId, kind: "photo", state: "passed", item },
      words: "A lamp.",
      kept: "file",
    });
    expect((await tool("shared_media_bring", { token, ticketId })).value).toEqual(brought);
    expect((await tool("shared_media", { token })).value.tickets).toEqual([brought.ticket]);
    expect(asked).toHaveLength(2);

    // A refused file comes back with the desk's reason, in plain words.
    const second = (await tool("shared_media_page", { token, kind: "photo" })).value;
    const secondId = String(second.ticketId);
    expect(await upload(String(second.pageUrl), "personal details")).toMatchObject({
      category: "personal-text",
    });
    expect((await tool("shared_media_bring", { token, ticketId: secondId })).value).toEqual({
      ticket: {
        ticketId: secondId,
        kind: "photo",
        state: "refused",
        outcome: "personal-text",
        reason: PERSONAL_TEXT,
      },
    });

    // A link left unused runs out: the app hears it couldn't be checked.
    const third = (await tool("shared_media_page", { token, kind: "photo" })).value;
    const thirdId = String(third.ticketId);
    await database.psqlQuery(
      fixture.tools,
      fixture.environment,
      `UPDATE clockgrove.media_desk_tickets SET expires_at = issued_at WHERE ticket_id = '${thirdId}'`,
    );
    expect((await tool("shared_media_bring", { token, ticketId: thirdId })).value).toEqual({
      ticket: {
        ticketId: thirdId,
        kind: "photo",
        state: "unchecked",
        outcome: "expired",
        reason: NOT_CHECKED,
      },
    });

    // The player brings the file's thing into the world, and really deletes it from the same app.
    const { thingId } = (await tool("shared_bring", { token, item })).value.outcome as Body;
    expect((await tool("shared_media_delete", { token, thingId })).value).toEqual({
      erased: true,
      thing: "withdrawn",
    });
    expect(gone).toEqual([item]);

    // Issue 1930: the same rules and desk serve the world's private games, asked as the local world
    // whatever its port. There the world's owner deletes what a guest brought.
    const started = (await tool("start_game", {})).value;
    const game = { gameId: String(started.gameId), token: String(started.token) };
    const terms = (await tool("game_media", game)).value.notice as { version: string };
    const link = (await tool("game_media_page", { ...game, kind: "photo", agree: terms.version }))
      .value;
    expect(await upload(String(link.pageUrl))).toMatchObject({ status: "passed" });
    const passed = (await tool("game_media_bring", { ...game, ticketId: link.ticketId })).value;
    const mine = (passed.ticket as { item: string }).item;
    const held = await tool("act", { ...game, action: { kind: "bring", item: mine } });
    expect(held.value.inventory).toEqual([expect.objectContaining({ name: "Print" })]);
    const erase = async (credential: string) => {
      const response = await fetch(
        new URL(`/v1/private-games/${game.gameId}/media/erase`, live.origin),
        {
          method: "POST",
          headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
          body: JSON.stringify({ version: 1, item: mine }),
        },
      );
      return { status: response.status, body: await response.json() };
    };
    expect((await erase(live.player.credential)).status).toBe(404);
    expect(await erase(live.owner.credential)).toEqual({
      status: 200,
      body: { erased: true, thing: "withdrawn" },
    });
    expect(gone).toEqual([item, mine]);
  });
});
