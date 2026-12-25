// test-tier: 0
// test-seconds: 12
// test-claim: Before a player's first photo the world shows who will see it, which services check
//   it and how to delete it, and gives no ticket until they say yes, which they can take back;
//   refuses a ticket for a kind its rules don't allow, a muted player, or a full player's or
//   world's limit, each by name; binds a ticket to one player, kind and world, answers it once and
//   lets it run out; shows only that player, over HTTP and /mcp, that it is being checked, passed,
//   refused with the desk's reason or couldn't be checked, while play goes on; and never lets the
//   file into a world route, /mcp, its database or its log.

// Issue 1929: before a player's first photo the world shows them who will see it, which services
// check it and how to delete it, and gives no ticket until they say yes, which they can take back.
// A ticket is given only for a kind the world's rules allow, to a player no moderator muted, with
// room under their own and the world's limit, and each refusal says which; it is one player's, for
// one kind, answered once, and runs out. The player alone follows it, over HTTP and /mcp, to
// passed, refused with the desk's reason, or couldn't be checked just now, and play goes on. The
// file goes only to the desk: never through the world, /mcp, its journal, its database or its log.
// Real dev:world: PostgreSQL, workerd, HTTP and /mcp; the desk is a loopback stand-in that checks
// the world's tickets as the desk does (the desk's own once-only ticket check is proved in
// apps/media-desk/test/intake.journey.test.ts).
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
// What the player sends the desk; it must never show up anywhere in the world.
const MARKER = "file-bytes-1929-never-in-the-world";
// The desk's fixed sentences (apps/media-desk/docs/media-desk.md, Refusals), as literals.
const REFUSAL_REASONS = {
  ticket: "This upload had no valid ticket from the world, so nothing was kept.",
  "personal-text":
    "This photo shows readable personal details, so it was deleted and nothing was kept.",
} as const;
const NOT_CHECKED =
  "It couldn't be checked just now, so nothing was kept. Carry on playing, and try again later.";

/** The shared lighthouse, whose visitors may bring two photographs each and three in all. */
async function lighthouse(): Promise<string> {
  const pack = await mkdtemp(path.join(tmpdir(), "media-follow-"));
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

it("shows the notice and takes a yes before any ticket, refuses each missing condition by name, and lets only the player follow a once-only ticket over HTTP and /mcp while the file stays at the desk", async () => {
  const world = await keys();
  const desk = await keys();
  const pack = await lighthouse();
  const games = await mkdtemp(path.join(tmpdir(), "media-follow-games-"));
  onTestFinished(() => rm(games, { recursive: true, force: true }));

  // The stand-in desk: it takes a ticket the world signed, once, reads the file and either passes
  // it with a receipt for the ticket's sender or, for a file that says so, refuses it.
  const used = new Set<string>();
  const erased: string[] = [];
  let issuer = "";
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const answer = (status: number, body: Body) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const token = request.headers.authorization?.replace(/^Bearer /u, "") ?? "";
    const refusal = (category: keyof typeof REFUSAL_REASONS, status: number) =>
      answer(status, { error: "media-refused", category, reason: REFUSAL_REASONS[category] });
    try {
      if (request.url === "/erase") {
        const { payload } = await jwtVerify(token, world.publicKey, {
          typ: "media-erase+jwt",
          audience: "clockgrove-media-desk",
          issuer,
        });
        erased.push(String(payload.item));
        return answer(200, { erased: true });
      }
      const { payload } = await jwtVerify(token, world.publicKey, {
        typ: "media-ticket+jwt",
        audience: "clockgrove-media-desk",
        issuer,
      });
      if (request.url !== "/intake" || used.has(String(payload.jti))) return refusal("ticket", 401);
      used.add(String(payload.jti));
      if (Buffer.concat(chunks).includes("personal")) return refusal("personal-text", 422);
      const item = crypto.randomUUID();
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
      answer(200, { status: "passed", item, kind: payload.kind, keep: payload.keep, receipt });
    } catch {
      refusal("ticket", 401);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const deskUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const logs: string[] = [];
    const stop = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<LocalWorldReady>();
    const running = runLocalWorld(
      {
        database: { fixture, mode: "provision" },
        pack,
        port: 0,
        sessionMs: 5 * 60_000,
        privateGameDirectory: games,
        onRuntimeLog: (line) => logs.push(line),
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
    issuer = `clockgrove-local#world-${createHash("sha256").update(`${live.scope.tenantId}\0${live.scope.worldId}`).digest("hex")}`;
    const sql = async (query: string) =>
      (await database.psqlQuery(fixture.tools, fixture.environment, query)).trim();

    // The guest plays through /mcp; the member is someone else in the same world.
    const { client } = eventClient("media-guest");
    await client.connect(new StreamableHTTPClientTransport(new URL(`${live.origin}/mcp`)));
    onTestFinished(() => client.close());
    const tool = async (name: string, args: Body) => {
      const result = await client.callTool({ name, arguments: args });
      const { text } = (result.content as { text: string }[])[0]!;
      return { error: result.isError === true, value: JSON.parse(text) as Body };
    };
    const joined = (await tool("shared_join", {})).value;
    const guest = String(joined.token);
    const scope = { ...live.scope };
    const as = (credential: string) => async (route: string, body: Body) => {
      const response = await fetch(new URL(`/v1/runtime/media/${route}`, live.origin), {
        method: "POST",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
        body: JSON.stringify({ version: 1, ...scope, ...body }),
      });
      return { status: response.status, body: (await response.json()) as Body };
    };
    const g = as(guest);
    const member = as(live.player.credential);
    const follow = async () => (await tool("shared_media", { token: guest })).value;
    const send = async (ticket: string, text = "a photo") =>
      (
        await fetch(`${deskUrl}/intake`, {
          method: "POST",
          headers: { authorization: `Bearer ${ticket}` },
          body: `${MARKER} ${text}`,
        })
      ).json() as Promise<Body>;

    // 1. The notice, over /mcp and HTTP alike, before any yes; no ticket without one.
    const first = await follow();
    expect(first).toEqual({
      notice: {
        version: expect.stringMatching(/^[0-9a-f]{64}$/u),
        seenBy:
          "You, and the world's owner, who runs the media desk that checks your file and keeps it in their own storage. Nobody else can open it unless you bring it into the world: then whoever finds it can show or play it, and open the file while signed in to the world. Those in the room, characters too, learn its words. Leaving it where others can take it also says yes to this: whoever holds it can write on it, tear it up or answer it with one of theirs. While you hold it, nobody else can.",
        checkedBy: [
          {
            service: "Amazon Rekognition (AWS)",
            does: "looks for nudity, bank cards, identity documents, children and readable text in a photo",
          },
          { service: "Anthropic", does: "describes a photo in a few plain sentences" },
          {
            service: "Vercel AI Gateway, to the model the world's owner chooses",
            does: "reads the description or what was said for personal details and sexual content",
          },
        ],
        deleting:
          "Erase anything you brought whenever you like (media erase): the desk deletes the file and the world forgets its description. If you brought it into the world, it is taken out, and characters forget it. The world's owner can delete it too. Whoever holds it can tear it up: then its file and words are erased too and can't be brought back, and the world records who did it and when. Deleting can't undo copies in your own messages or saved by you or anyone who opened it, a line a character has already said about it, or your saved chat until it ends. A file that fails a check is deleted at once and nothing of it is kept. Taking back your yes stops new uploads, and others opening your files from then on; erase what you brought to remove that too.",
      },
      agreed: false,
      tickets: [],
    });
    expect((await g("status", {})).body).toEqual(first);
    const version = (first.notice as { version: string }).version;
    expect(await g("ticket", { kind: "photo" })).toEqual({
      status: 403,
      body: {
        error: "media_consent_needed",
        reason: "Read what happens to what you bring, and say yes to it, before you send anything.",
      },
    });
    // A yes is to the notice as it stands: another version is no yes.
    expect((await g("consent", { agree: "0".repeat(64) })).body).toMatchObject({
      error: "media_notice_changed",
      notice: first.notice,
    });
    expect(await g("consent", { agree: version })).toEqual({ status: 200, body: { agreed: true } });
    expect((await follow()).agreed).toBe(true);

    // 2. The author's rules: no rule for recordings.
    expect(await g("ticket", { kind: "sound" })).toEqual({
      status: 403,
      body: { error: "media_not_allowed", reason: "This world doesn't take this kind of file." },
    });

    // 3. A ticket for one file, one player, one world and one kind, that runs out.
    const one = await g("ticket", { kind: "photo" });
    expect(one.status).toBe(200);
    const ticket = String(one.body.ticket);
    const claims = decodeJwt(ticket);
    expect(claims).toMatchObject({ iss: issuer, kind: "photo", jti: one.body.ticketId });
    expect(claims.exp! - claims.iat!).toBe(600);
    const guestPrincipal = String(claims.sub);
    expect(guestPrincipal).not.toBe(live.player.principalId);

    // 4. Being checked, seen by the guest over /mcp; nobody else learns it exists.
    const ticketId = String(one.body.ticketId);
    expect((await follow()).tickets).toEqual([{ ticketId, kind: "photo", state: "checking" }]);
    expect((await member("status", {})).body.tickets).toEqual([]);
    const absent = { status: 404, body: { error: "media_ticket_not_found" } };
    expect(await member("report", { ticketId, outcome: "busy" })).toEqual(absent);
    expect(await member("report", { ticketId: crypto.randomUUID(), outcome: "busy" })).toEqual(
      absent,
    );

    // The file goes to the desk; the receipt comes back to the world and passes the ticket.
    const passed = await send(ticket);
    expect(passed.status).toBe("passed");
    expect(await member("receipt", { receipt: passed.receipt, ticketId })).toEqual({
      status: 422,
      body: { error: "media_receipt_refused" },
    });
    const kept = await g("receipt", { receipt: passed.receipt, ticketId });
    expect(kept).toEqual({
      status: 200,
      body: { item: passed.item, kind: "photo", words: "A lamp.", kept: "file" },
    });
    expect(await g("receipt", { receipt: passed.receipt, ticketId })).toEqual(kept);
    const passedTicket = { ticketId, kind: "photo", state: "passed", item: passed.item };
    expect((await g("status", {})).body.tickets).toEqual([passedTicket]);
    // Used twice: the desk takes it once, and the world takes one answer for it.
    expect((await send(ticket)).category).toBe("ticket");
    expect(await g("report", { ticketId, outcome: "busy" })).toEqual({
      status: 409,
      body: { error: "media_ticket_used" },
    });

    // A refusal, with the desk's own sentence.
    const two = await g("ticket", { kind: "photo" });
    const refusedId = String(two.body.ticketId);
    const refusedAnswer = await send(String(two.body.ticket), "personal details");
    expect(refusedAnswer.category).toBe("personal-text");
    const refusedTicket = {
      ticketId: refusedId,
      kind: "photo",
      state: "refused",
      outcome: "personal-text",
      reason: REFUSAL_REASONS["personal-text"],
    };
    expect(await g("report", { ticketId: refusedId, outcome: "personal-text" })).toEqual({
      status: 200,
      body: { ticket: refusedTicket },
    });
    expect((await g("report", { ticketId: refusedId, outcome: "busy" })).status).toBe(409);

    // 2. Limits: the guest's one kept photo and one being checked fill their two.
    const three = await g("ticket", { kind: "photo" });
    expect(three.status).toBe(200);
    expect(await g("ticket", { kind: "photo" })).toEqual({
      status: 403,
      body: {
        error: "media_player_limit",
        reason: "You've brought as many of these as this world lets one player bring.",
      },
    });
    const memberNotice = (await member("status", {})).body.notice as { version: string };
    expect(memberNotice.version).toBe(version);
    expect((await member("consent", { agree: version })).status).toBe(200);
    const memberTicket = await member("ticket", { kind: "photo" });
    expect(memberTicket.status).toBe(200);
    expect(await member("ticket", { kind: "photo" })).toEqual({
      status: 403,
      body: {
        error: "media_world_limit",
        reason: "This world has taken as many of these as it can hold.",
      },
    });

    // 5. The desk can't be reached: the guest hears so, and play goes on.
    const threeId = String(three.body.ticketId);
    const unreachable = {
      ticketId: threeId,
      kind: "photo",
      state: "unchecked",
      outcome: "unreachable",
      reason: NOT_CHECKED,
    };
    expect(await g("report", { ticketId: threeId, outcome: "unreachable" })).toEqual({
      status: 200,
      body: { ticket: unreachable },
    });
    expect((await follow()).tickets).toEqual([unreachable, refusedTicket, passedTicket]);
    const look = await tool("shared_look", { token: guest });
    expect(look.error).toBe(false);
    expect(look.value.place).toBeDefined();

    // 2. A report frees a ticket's place, but its file still counts when its receipt comes: the
    // guest's kept photo and the new ticket fill their two, so the reported ticket's photo is
    // refused, the desk erases it, and its receipt is spent; the new ticket's own photo still fits.
    const four = await g("ticket", { kind: "photo" });
    expect(four.status).toBe(200);
    const fourId = String(four.body.ticketId);
    const early = await send(String(three.body.ticket));
    expect(early.status).toBe("passed");
    const noRoom = {
      status: 403,
      body: {
        error: "media_player_limit",
        reason: "You've brought as many of these as this world lets one player bring.",
      },
    };
    expect(await g("receipt", { receipt: early.receipt, ticketId: threeId })).toEqual(noRoom);
    expect(erased).toEqual([early.item]);
    expect(await g("receipt", { receipt: early.receipt })).toEqual({
      status: 410,
      body: { error: "media_item_erased" },
    });
    const fourth = await send(String(four.body.ticket));
    expect(await g("receipt", { receipt: fourth.receipt, ticketId: fourId })).toEqual({
      status: 200,
      body: { item: fourth.item, kind: "photo", words: "A lamp.", kept: "file" },
    });
    expect((await follow()).tickets).toEqual([
      { ticketId: fourId, kind: "photo", state: "passed", item: fourth.item },
      unreachable,
      refusedTicket,
      passedTicket,
    ]);

    // 3. A ticket that runs out unanswered couldn't be checked, and frees its place.
    const memberId = String(memberTicket.body.ticketId);
    await sql(
      `UPDATE clockgrove.media_desk_tickets SET expires_at = issued_at WHERE ticket_id = '${memberId}'`,
    );
    expect((await member("status", {})).body.tickets).toEqual([
      {
        ticketId: memberId,
        kind: "photo",
        state: "unchecked",
        outcome: "expired",
        reason: NOT_CHECKED,
      },
    ]);

    // 2. A muted player may bring nothing; the refusal says so.
    await sql(`SET session_replication_role = replica;
      INSERT INTO clockgrove.visitor_reviews VALUES
        ('${live.scope.tenantId}', '${live.scope.worldId}', 1, 'event-1929', '${live.player.principalId}', '{}', true);
      INSERT INTO clockgrove.visitor_moderator_actions (tenant_id,world_id,review_id,action_id,moderator,speaker,action)
        VALUES ('${live.scope.tenantId}', '${live.scope.worldId}', 1, 1, 'moderator', '${live.player.principalId}', 'mute');`);
    expect(await member("ticket", { kind: "photo" })).toEqual({
      status: 403,
      body: {
        error: "media_player_muted",
        reason: "You can't bring things into this world while a moderator has muted you.",
      },
    });

    // 1. The yes taken back: no ticket again.
    expect(await g("consent", { agree: false })).toEqual({ status: 200, body: { agreed: false } });
    expect((await follow()).agreed).toBe(false);
    expect((await g("ticket", { kind: "photo" })).body.error).toBe("media_consent_needed");

    // 6. No world route or tool takes the file: sent anyway, it is refused, and its bytes are in
    // no log, journal entry or table of the world.
    const raw = await fetch(new URL("/v1/runtime/media/receipt", live.origin), {
      method: "POST",
      headers: { authorization: `Bearer ${guest}`, "content-type": "application/octet-stream" },
      body: `${MARKER} a photo`,
    });
    expect(raw.status).toBe(400);
    const { tools } = await client.listTools();
    expect(
      Object.keys(tools.find(({ name }) => name === "shared_media")?.inputSchema.properties ?? {}),
    ).toEqual(["token"]);
    expect((await tool("shared_media", { token: guest, file: MARKER })).value).not.toHaveProperty(
      "file",
    );
    const hex = Buffer.from(MARKER).toString("hex");
    const found =
      await sql(`SELECT coalesce(string_agg(format('%I.%I', schemaname, tablename), ','), 'none')
      FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
        AND (xpath('/row/n/text()', query_to_xml(format(
          'SELECT count(*) AS n FROM %I.%I r WHERE r::text LIKE %L OR r::text LIKE %L',
          schemaname, tablename, '%${MARKER}%', '%${hex}%'), false, true, '')))[1]::text::int > 0`);
    expect(found).toBe("none");
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.filter((line) => line.includes(MARKER) || line.includes(hex))).toEqual([]);
  });
});
