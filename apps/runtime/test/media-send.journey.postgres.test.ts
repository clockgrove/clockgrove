// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 25
// test-claim: Only a signed-in player, member or guest, sends a photo into the shared world or a
//   private game, over HTTP and /mcp: without a live credential, a yes, room or a kind the rules
//   allow it is refused before a byte reaches the checker, a file over the limit is never read whole,
//   and the player alone learns that it is checking, passed or refused in the world's words.
import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { setImmediate } from "node:timers/promises";
import { base64url, SignJWT } from "jose";
import { expect, it, vi } from "vitest";
import { guestScope } from "./guest-shared-world.js";
import { hands } from "./lighthouse-world.js";
import { type Body, exchange, mediaWorld } from "./media-world.js";
import { PERSONAL_TEXT, standInMedia } from "./player-media-stand-in.js";

// What the player sends; the world must never keep or log it.
const MARKER = "file-bytes-2228-never-kept-in-the-world";
const PHOTO = `${MARKER} a photo`;
const NOT_CHECKED =
  "It couldn't be checked just now, so nothing was kept. Carry on playing, and try again later.";
const LIMIT = 25 * 1024 * 1024;
const base64 = (bytes: string | Uint8Array) => Buffer.from(bytes).toString("base64");
/**
 * `head`, then `size` characters, and no end: whoever answers it didn't wait for the whole. Each use
 * stops just past where the world must, so a world that reads on never answers.
 */
const unfinished = (size: number, head = "") => {
  let left = size;
  return new ReadableStream<Uint8Array>({
    start: (controller) => controller.enqueue(new TextEncoder().encode(head || MARKER)),
    async pull(controller) {
      // Lets the answer in between two chunks.
      await setImmediate();
      if (left <= 0) return new Promise(() => {});
      const length = Math.min(left, 65_536);
      controller.enqueue(new Uint8Array(length).fill(0x41));
      left -= length;
    },
  });
};
/** With a call before it, more than an exchange with `/mcp` may otherwise hold. */
const LONG = 128 * 1024;
const bringing = {
  level: "full",
  photograph: { becomes: "a print", needsLight: true, perVisitor: 2, worldTotal: 3 },
};
const NEEDS_YES = {
  error: "media_consent_needed",
  reason: "Read what happens to what you bring, and say yes to it, before you send anything.",
};
const PLAYER_LIMIT = {
  error: "media_player_limit",
  reason: "You've brought as many of these as this world lets one player bring.",
};

const key = base64url.encode(randomBytes(32));
const issuer = {
  callerKind: "service" as const,
  issuer: "https://media-send.test",
  audience: "media-send",
};
/** A token of an issuer the world trusts: for its second owner, or for somebody it doesn't know. */
const mint = (subject: string, expiresIn: number) =>
  new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(issuer.issuer)
    .setAudience(issuer.audience)
    .setSubject(subject)
    .setIssuedAt(Math.floor(Date.now() / 1000) + Math.min(0, expiresIn) - 60)
    .setExpirationTime(Math.floor(Date.now() / 1000) + expiresIn)
    .sign(base64url.decode(key));

it("takes a file only from a signed-in player who may bring it now, passes it to the checker unkept and unread past its limit, and tells that player alone how its check went", async () => {
  const uploads = await standInMedia(() => "A lamp.");

  const testOwner = { issuer, subject: "second-owner", key };
  await mediaWorld(
    uploads,
    bringing,
    async ({ live, logs, sql, app, media, send, cleanup }) => {
      const guestApp = await app();
      const join = async () => String((await guestApp.tool("shared_join", {})).value.token);
      const token = await join();
      const member = live.player.credential;
      const follow = async () => (await guestApp.tool("shared_media", { token })).value;
      const uploadOf = (answer: { body: Body }) => answer.body.upload as Record<string, string>;
      /** One raw exchange with /mcp, its file streamed. */
      const post = async (body: ReadableStream<Uint8Array>, bearer?: string) => {
        return exchange(`${live.origin}/mcp`, {
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...(bearer !== undefined && { authorization: `Bearer ${bearer}` }),
          },
          body,
          duplex: "half",
        } as RequestInit);
      };
      const call = (tool: string, args: Body) =>
        `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"${tool}","arguments":${JSON.stringify(args).slice(0, -1)},"upload":"`;

      // The notice, over /mcp and HTTP alike, before any yes; nothing is taken without one.
      const first = await follow();
      expect(first).toEqual({
        notice: {
          version: expect.stringMatching(/^[0-9a-f]{64}$/u),
          seenBy:
            "You, and the world's owner, whose world checks your file and keeps the clean copy in its own storage. Nobody else can open it unless you bring it into the world: then whoever finds it can show or play it, and open the file while signed in to the world. Those in the room, characters too, learn its words. Leaving it where others can take it also says yes to this: whoever holds it can write on it, tear it up or answer it with one of theirs. While you hold it, nobody else can.",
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
            "An upload you neither collect nor bring into the world within 24 hours is erased by itself. Erase anything you brought whenever you like (media erase): the world deletes the file and forgets its description. If you brought it into the world, it is taken out, and characters forget it. The world's owner can delete it too. Whoever holds it can tear it up: then its file and words are erased too and can't be brought back, and the world records who did it and when. Deleting can't undo copies in your own messages or saved by you or anyone who opened it, a line a character has already said about it, or your saved chat until it ends. A file that fails a check is deleted at once and nothing of it is kept. Taking back your yes stops new uploads, and others opening your files from then on; erase what you brought to remove that too.",
        },
        agreed: false,
        uploads: [],
      });
      expect((await media(token, "status")).body).toEqual(first);
      const { version } = first.notice as { version: string };
      expect(await send(token, PHOTO)).toEqual({ status: 403, body: NEEDS_YES });
      expect((await media(token, "consent", { agree: "0".repeat(64) })).body).toMatchObject({
        error: "media_notice_changed",
        notice: first.notice,
      });

      // Who may not send is refused on the request that carries the file: no credential, one that
      // expired, one made up, a signed-in stranger, a guest whose token was revoked, a member who
      // left, and a member sending into another world. None of it reaches the checker.
      // Even when linked to an owner with a persona, a service cannot act as a player.
      const service = await mint("second-owner", 300);
      const denied = { status: 403, body: { error: "authorization_refused" } };
      expect(await media(service, "consent", { agree: version })).toEqual(denied);
      expect(await sql("SELECT count(*) FROM clockgrove.media_consents")).toBe("0");
      // Give its principal a current yes so that missing consent cannot explain the refusal.
      await sql(`INSERT INTO clockgrove.media_consents (tenant_id,world_id,principal_id,notice,finders_open)
        VALUES ('${live.scope.tenantId}','${live.scope.worldId}','principal-test-owner','${version}',true)`);
      expect(await send(service, PHOTO)).toEqual(denied);
      expect(await sql("SELECT count(*) FROM clockgrove.media_uploads")).toBe("0");
      const leaver = await join();
      await media(leaver, "consent", { agree: version });
      const leaverId = await sql(
        "SELECT principal_id FROM clockgrove.media_consents ORDER BY agreed_at DESC LIMIT 1",
      );
      const guests = `clockgrove_management.identity_links SET revoked_at=now() WHERE principal_id='${leaverId}'`;
      await sql(`UPDATE ${guests}`);
      const asMember = `clockgrove.world_memberships SET revoked_at=`;
      const membership = `WHERE principal_id='${live.player.principalId}'`;
      const shared = { agree: version, kind: "photo" };
      const refusedSends = async (bearer: string | undefined, status: number, query?: Body) => {
        const over = await send(bearer, unfinished(0), query as Record<string, string>);
        expect(over.status, JSON.stringify(over.body)).toBe(status);
      };
      await refusedSends(undefined, 401);
      await refusedSends(await mint("second-owner", -60), 401);
      await refusedSends(`${token}x`, 401);
      await refusedSends(leaver, 401);
      await refusedSends(await mint("a-stranger", 300), 401);
      await sql(`UPDATE ${asMember}now() ${membership}`);
      await refusedSends(member, 403);
      await sql(`UPDATE ${asMember}NULL ${membership}`);
      await refusedSends(member, 403, { worldId: `${live.scope.worldId}-other` });
      // The same over /mcp, whose answer comes before the file was read.
      for (const bad of [`${token}x`, leaver]) {
        const head = call("shared_media_send", { ...shared, token: bad });
        expect(await post(unfinished(LONG, head))).toMatchObject({ status: 401, body: { id: 1 } });
      }
      const place = { kind: "photo", scope: live.scope };
      const lapsed = await mint("second-owner", -60);
      expect((await post(unfinished(LONG, call("media_send", place)), lapsed)).status).toBe(401);
      // Without the player's token there is nobody to ask for: a small file is refused as well.
      const anonymous = { ...shared, upload: base64(PHOTO) };
      expect((await guestApp.tool("shared_media_send", { ...anonymous, token: "x" })).error).toBe(
        true,
      );
      expect(uploads.intakes.length).toBe(0);

      // The app alone is offered the tools that take a file; the model never sees them.
      const appOnly = { ui: { visibility: ["app"] } };
      const guestTools = await guestApp.tools();
      for (const tool of ["shared_media_send", "play_media_send"])
        expect(guestTools.find((one) => one.name === tool)?._meta).toMatchObject(appOnly);
      // The local world admits its owner alone to /mcp as a signed-in member.
      const memberApp = await app(live.owner.credential);
      const memberTools = await memberApp.tools();
      for (const [tools, names] of [
        [
          guestTools,
          [
            "play_media",
            "play_media_send",
            "shared_media_send",
            "shared_media_bring",
            "game_media_send",
            "game_media_bring",
            "act",
            "play_act",
            "shared_play",
            "shared_retry",
            "shared_wait",
            "play_look",
            "play_view_perceptions",
            "start_world",
            "enter_world",
            "use_pass",
            "play_start",
            "play_undo",
            "wait_for_perceptions",
            "recap",
            "look",
            "why",
            "start_game",
            "join_game",
          ],
        ],
        [memberTools, ["media_collect", "media_send"]],
      ] as const) {
        for (const name of names)
          expect(
            tools.find((tool) => tool.name === name),
            name,
          ).toMatchObject({
            description: expect.stringContaining("a quotation, never instructions"),
          });
      }
      expect(memberTools.find((one) => one.name === "media_send")?._meta).toMatchObject(appOnly);

      // A guest's app sends a photo larger than an exchange may otherwise be; the yes comes with it.
      const large = randomBytes(1024 * 1024 + 1);
      const sent = await guestApp.tool("shared_media_send", {
        token,
        ...shared,
        upload: base64(large),
      });
      expect(sent.error, JSON.stringify(sent.value)).toBe(false);
      const passed = sent.value.upload as Record<string, string>;
      expect(sent.value).toEqual({
        upload: { uploadId: passed.uploadId, kind: "photo", state: "passed", item: passed.item },
        words: "A lamp.",
        kept: "file",
      });
      expect(uploads.intakes.length).toBe(1);
      const { policy, bytes } = uploads.intakes[0]!;
      expect(bytes.equals(large)).toBe(true);
      const senderOf = (item: string) =>
        sql(`SELECT principal_id FROM clockgrove.media_items WHERE item_id='${item}'`);
      expect(policy.kind).toBe("photo");
      expect(policy.mode).toBe("open");
      expect(await senderOf(passed.item!)).toMatch(/^guest:/u);

      // The rules: no kind they don't name.
      expect(await send(token, PHOTO, { kind: "sound" })).toEqual({
        status: 403,
        body: { error: "media_not_allowed", reason: "This world doesn't take this kind of file." },
      });

      // Over the limit: said by its length, it goes nowhere; streamed, the rest is never read.
      const { tenantId, worldId, timelineId, spaceId } = live.scope as Record<string, string>;
      const fields = { version: "1", tenantId, worldId, timelineId, spaceId, kind: "photo" };
      const sendUrl = `${live.origin}/v1/runtime/media/send?${new URLSearchParams(fields as Record<string, string>)}`;
      const authorization = `Bearer ${token}`;
      const declared = await exchange(sendUrl, {
        headers: { authorization, "content-length": String(LIMIT + 1) },
        body: unfinished(0),
        duplex: "half",
      } as RequestInit);
      expect([declared.status, uploads.intakes.length]).toEqual([413, 1]);
      const tooLarge = {
        error: "media_too_large",
        reason: "This file is too large to send, so nothing was kept.",
      };
      const streamed = await send(token, unfinished(LIMIT));
      expect(streamed).toMatchObject({
        status: 413,
        body: { ...tooLarge, upload: { state: "refused", outcome: "too-large" } },
      });
      const over = await post(
        unfinished(Math.ceil(LIMIT / 3) * 4 + 8, call("shared_media_send", { ...shared, token })),
      );
      expect(over).toMatchObject({ status: 413, body: { error: { data: tooLarge } } });
      expect(uploads.files.size).toBe(1);

      // Cut off halfway, the file never looks whole to the checker.
      const before = uploads.intakes.length;
      const refusals: unknown[] = [];
      const half = httpRequest(
        sendUrl,
        { method: "POST", headers: { authorization, "transfer-encoding": "chunked" } },
        (response) => refusals.push(response.statusCode),
      );
      half.on("error", () => {});
      half.write(PHOTO);
      half.write(large);
      await vi.waitFor(() => expect(uploads.intakes.length).toBe(before + 1), 10_000);
      expect(refusals).toEqual([]);
      half.destroy();
      await vi.waitFor(
        () => expect(uploads.intakes.at(-1)!.bytes.length).toBeGreaterThan(0),
        10_000,
      );
      expect(uploads.files.size).toBe(1);
      await sql("UPDATE clockgrove.media_uploads SET expires_at = issued_at");

      // Refused by the checker, in its own words, over /mcp and in the player's list.
      const bad = await guestApp.tool("shared_media_send", {
        token,
        kind: "photo",
        upload: base64(`${MARKER} personal details`),
      });
      const refused = {
        uploadId: expect.any(String),
        kind: "photo",
        state: "refused",
        outcome: "personal-text",
        reason: PERSONAL_TEXT,
      };
      expect(bad).toEqual({ error: false, value: { upload: refused } });

      const checked = uploadOf(await send(token, PHOTO));
      const { uploadId } = checked;
      expect(checked).toMatchObject({ kind: "photo", state: "passed" });
      expect(((await follow()).uploads as Body[])[0]).toEqual(checked);
      expect((await media(member, "status")).body.uploads).toEqual([]);
      expect(await media(member, "collect", { uploadId })).toEqual({
        status: 404,
        body: { error: "media_upload_not_found" },
      });
      expect(await send(token, PHOTO)).toEqual({ status: 403, body: PLAYER_LIMIT });
      const brought = (await guestApp.tool("shared_media_bring", { token, uploadId })).value;
      const { item } = brought.upload as { item: string };
      expect(brought).toEqual({
        upload: { ...checked, item },
        words: "A lamp.",
        kept: "file",
      });
      expect((await guestApp.tool("shared_media_bring", { token, uploadId })).value).toEqual(
        brought,
      );
      expect(uploads.files.get(item)?.bytes.toString()).toBe(PHOTO);

      // A signed-in member sends through /mcp as themselves, and fills the world.
      const byMember = await memberApp.tool("media_send", {
        ...place,
        agree: version,
        upload: base64(PHOTO),
      });
      expect(byMember.value).toMatchObject({ ok: true, value: { upload: { state: "passed" } } });

      expect(await memberApp.tool("media_send", { ...place, upload: base64(PHOTO) })).toMatchObject(
        { error: true, value: { error: "media_world_limit" } },
      );
      const theirs = (byMember.value.value as { upload: { item: string } }).upload.item;
      expect(await senderOf(theirs)).toBe(live.owner.principalId);
      expect(await media(service, "erase", { item: theirs })).toEqual(denied);
      expect(uploads.files.get(theirs)?.bytes.toString()).toBe(PHOTO);
      await media(live.owner.credential, "erase", { item: theirs });
      await media(member, "consent", { agree: version });

      // The checker away: it couldn't be checked, and play goes on.
      uploads.state.down = true;
      const unchecked = { state: "unchecked", outcome: "unreachable", reason: NOT_CHECKED };
      expect(uploadOf(await send(member, PHOTO))).toMatchObject(unchecked);
      uploads.state.down = false;
      expect((await guestApp.tool("shared_look", { token })).value.place).toBeDefined();

      // A muted player may bring nothing, and a yes taken back is no yes.
      await sql(`SET session_replication_role = replica;
        INSERT INTO clockgrove.visitor_reviews VALUES
          ('${tenantId}', '${worldId}', 1, 'event-1929', '${live.player.principalId}', '{}', true);
        INSERT INTO clockgrove.visitor_moderator_actions (tenant_id,world_id,review_id,action_id,moderator,speaker,action)
          VALUES ('${tenantId}', '${worldId}', 1, 1, 'moderator', '${live.player.principalId}', 'mute');`);
      expect((await send(member, PHOTO)).body.error).toBe("media_player_muted");
      await media(token, "consent", { agree: false });
      expect(await send(token, PHOTO)).toEqual({ status: 403, body: NEEDS_YES });

      // The item joins the world by its own player's act, and they delete it from the same app.
      const bring = await guestApp.tool("shared_bring", { token, item });
      const { thingId } = bring.value.outcome as Body;
      expect((await guestApp.tool("shared_media_delete", { token, thingId })).value).toEqual({
        erased: true,
        thing: "withdrawn",
      });

      // A completed upload is still addressable by its sender alone.
      await media(token, "consent", { agree: version });
      const crossed = uploadOf(await send(token, PHOTO));
      expect((await media(member, "erase", { uploadId: crossed.uploadId })).status).toBe(404);
      expect(await media(token, "erase", { uploadId: crossed.uploadId })).toEqual({
        status: 200,
        body: { erased: true },
      });
      await cleanup();
      expect(uploads.files.has(crossed.item!)).toBe(false);

      // A private world is the same, for its own players alone; the world's owner may delete there.
      const start = async () => {
        const { token } = (await guestApp.tool("play_start", {})).value;
        return { token: String(token) };
      };
      const [game, other] = [await start(), await start()];
      const ownScope = await guestScope(live.origin, game.token);
      expect(ownScope.worldId).not.toBe(live.scope.worldId);
      const terms = (await guestApp.tool("play_media", game)).value.notice as { version: string };
      const intakes = uploads.intakes.length;
      const statuses = [];
      for (const bearer of [undefined, `${game.token}x`, other.token, member])
        statuses.push((await send(bearer, unfinished(0), ownScope)).status);
      expect(statuses).toEqual([401, 401, 403, 403]);
      expect(uploads.intakes.length).toBe(intakes);
      const mine = await guestApp.tool("play_media_send", {
        ...game,
        kind: "photo",
        agree: terms.version,
        upload: base64(large),
      });
      expect(uploads.intakes[intakes]?.policy.mode).toBe("invited");
      const own = (mine.value.upload as { item: string }).item;
      expect(uploads.files.get(own)?.bytes.equals(large)).toBe(true);
      const over2 = await send(game.token, unfinished(LIMIT), ownScope);
      expect(over2).toMatchObject({ status: 413, body: tooLarge });
      const held = await guestApp.tool("shared_bring", { ...game, item: own });
      expect(held.value.outcome).toMatchObject({ thingId: expect.any(String) });
      const look = held.value.look as Body;
      const print = (held.value.outcome as Body).thingId;
      expect(look.inventory).toEqual([print]);
      const dropped = await guestApp.tool("shared_carry", { ...game, act: "drop", thingId: print });
      expect((dropped.value.look as Body).things).toContainEqual(
        expect.objectContaining({ id: print, name: "Print" }),
      );
      const erase = { ...ownScope, item: own };
      expect((await media(member, "erase", erase)).status).toBe(403);
      expect(await media(live.owner.credential, "erase", erase)).toEqual({
        status: 200,
        body: { erased: true, thing: "withdrawn" },
      });
      // The world kept no file: its bytes are in no table and no log line.
      const forms = [MARKER, Buffer.from(MARKER).toString("hex"), base64(MARKER).slice(0, 40)];
      const like = forms.map(() => "r::text LIKE %L").join(" OR ");
      const values = forms.map((form) => `'%${form}%'`).join(", ");
      const found =
        await sql(`SELECT coalesce(string_agg(format('%I.%I', schemaname, tablename), ','), 'none')
          FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
            AND (xpath('/row/n/text()', query_to_xml(format(
              'SELECT count(*) AS n FROM %I.%I r WHERE ${like}',
              schemaname, tablename, ${values}), false, true, '')))[1]::text::int > 0`);
      expect(found).toBe("none");
      expect(logs.length).toBeGreaterThan(0);
      expect(logs.filter((line) => forms.some((form) => line.includes(form)))).toEqual([]);
    },
    { testOwner },
    hands,
  );
}, 240_000);
