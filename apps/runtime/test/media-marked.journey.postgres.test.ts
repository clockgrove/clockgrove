// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 25
// test-claim: Whoever holds a brought photo or recording writes on it, tears it up for good or answers it with their
//  own, over /mcp and HTTP, in the shared world and a private one, and the world tells each finder so.
// Issue 1932. Real dev:world: PostgreSQL, workerd, HTTP and /mcp; recorded check slot and bucket.
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { type Body, lighthouseWorld } from "./lighthouse-world.js";

const WORDS = "A red door with the number nine.";
const LAMP = "Look behind the lamp.";
const OIL = "Bring oil.";
const CHANGED = "Bring rope.";
const ALOUD = "Who left this here?";
const TOLD = `Written on it: “${LAMP}”\nWritten on it: “${OIL}”\n${WORDS}`;
const CARD = "my card is 4111 1111 1111 1111";

it("lets a holder write on, tear up and answer what was left, for every finder to know", async () => {
  await lighthouseWorld(WORDS, async (world) => {
    const { live, uploads, sql, catchUp, stored, tool, post, send, move } = world;
    const [ada, bo] = [await tool("play_join", {}), await tool("play_join", {})];
    const { notice } = await tool("play_media", { token: ada.token });
    expect(notice.seenBy).toContain("write on it, tear it up or answer it");
    expect(notice.deleting).toContain("can't be brought back");
    const bring = async ({ token }: Body, kind: string) => {
      const { notice } = await tool("play_media", { token });
      const file = { kind, upload: btoa(`a ${kind}`), agree: notice.version };
      const { uploadId, item } = (await tool("play_media_send", { token, ...file })).upload;
      const { outcome } = await tool("bring", { token, item });
      return { item, uploadId, thing: outcome.thingId };
    };
    /** Tears it up over HTTP: warned of first, then confirmed. */
    const tear = async ({ token }: Body, target: string, scope?: Body) => {
      const warned = await send(token, { kind: "tear", target }, scope);
      expect([warned.status, warned.text]).toEqual([
        409,
        expect.stringContaining("confirmation-required"),
      ]);
      const confirmed = { kind: "tear", target, confirmCommandId: warned.id };
      return (await send(token, confirmed, scope)).status;
    };
    const write = async ({ token }: Body, target: string, text: string, key?: string) =>
      (await tool("write", { token, target, text, ...(key && { key }) })).outcome;
    /** What was done to a thing, and the other thing each link names. */
    const marks = async ({ token }: Body, target: string) =>
      (await tool("provenance", { token, target })).causes.map((cause: Body) =>
        cause.thing ? [cause.category, cause.thing.id] : cause.category,
      );
    const play = ({ token }: Body, target: string) => tool("play", { token, target });

    // In its maker's hands nobody else reaches it; left, only whoever picks it up changes it.
    const photo = await bring(ada, "photo");
    expect((await write(bo, photo.thing, LAMP)).code).toBe("unknown-target");
    expect(await move(ada.token, "drop", photo.thing)).toBe(200);
    expect((await write(bo, photo.thing, LAMP)).code).toBe("not-held");
    expect(await move(bo.token, "pickup", photo.thing)).toBe(200);

    // The words are checked as speech is, and what is refused is kept nowhere.
    expect((await write(bo, photo.thing, CARD)).status).toBe("refused");
    expect((await write(bo, "beacon.lamp", LAMP)).code).toBe("not-media");
    const forged = { kind: "write", target: photo.thing, writing: "0".repeat(64) };
    expect((await send(bo.token, forged)).status).toBe(400);
    const writings = "SELECT count(*) FROM clockgrove.media_writings";
    expect(await sql(writings)).toBe("0");
    const { tenantId, worldId } = live.scope;
    await sql(
      `INSERT INTO clockgrove.visitor_moderation_settings VALUES ('${tenantId}','${worldId}','{lamp}')`,
    );
    // One key, or one command's bytes, writes once.
    for (const _ of [1, 2])
      expect((await write(bo, photo.thing, LAMP, "w")).status).toBe("committed");
    const second = await send(bo.token, { kind: "write", target: photo.thing, text: OIL });
    expect([second.status, (await second.again()).status]).toEqual([200, 200]);
    expect(await sql(writings)).toBe("2");
    // The transaction that put them on the thing stored them: none before it had their words.
    const together = `SELECT bool_and(w.recorded_at >= e.recorded_at) FROM clockgrove.media_writings AS w
      JOIN clockgrove.events AS e ON e.payload->>'writingId' = w.writing_id`;
    expect(await sql(together)).toBe("t");
    // Each is reviewed once, as words said to whoever stands in the room are.
    const reviews = `SELECT string_agg(flagged||' '||persona_id,',' ORDER BY review_id) FROM (
      SELECT DISTINCT r.review_id,r.flagged,m.persona_id
        FROM clockgrove.visitor_reviews AS r JOIN clockgrove.events AS e USING (tenant_id,event_id)
        JOIN clockgrove.world_memberships AS m ON m.world_id=r.world_id AND m.principal_id=ANY(r.targets)
        WHERE e.event_type='visitor.written') AS reviewed`;
    expect(await sql(reviews)).toBe(`true ${ada.personaId},false ${ada.personaId}`);
    // The same command with other words is another command, not the first one's answer.
    const command = decodeCanonicalNode(second.sent.command) as Body;
    command.payload.text = CHANGED;
    const changed = { ...second.sent, command: encodeCanonicalNode(command) };
    const reused = await post("/v1/runtime/commands", changed, bo.token);
    expect([reused.status, await reused.json()]).toMatchObject([
      409,
      { error: "command_id_reused" },
    ]);
    expect(await sql(writings)).toBe("2");
    // What a key keeps for its repeat has the words said aloud, and never the words written.
    await tool("say", { token: bo.token, text: ALOUD, key: "s" });
    expect([await stored(ALOUD), await stored(LAMP)]).toEqual([true, false]);

    // Whoever looks later reads them, in the feed and in what they open; the journal never holds them.
    expect(await move(bo.token, "drop", photo.thing)).toBe(200);
    const seen = await play(ada, photo.thing);
    expect(seen.media.words).toBe(TOLD);
    expect(seen.perceived.join()).toContain(LAMP);
    expect(seen.perceived.join()).toContain(" writes on ");
    const journal = `SELECT count(*) FROM clockgrove.command_receipts AS r LEFT JOIN clockgrove.events AS e
      USING (tenant_id,command_id) WHERE concat(convert_from(r.command_bytes,'UTF8'),r::text,e::text) ~ '${LAMP}|${OIL}'`;
    expect(await sql(journal)).toBe("0");

    // Bo answers with a recording of their own, and either one says so.
    const sound = await bring(bo, "sound");
    const reply = async (target: string) =>
      (await tool("reply", { token: bo.token, target, with: sound.thing })).outcome;
    expect((await reply(sound.thing)).code).toBe("same-object");
    expect((await reply(photo.thing)).status).toBe("committed");
    expect((await reply(photo.thing)).code).toBe("unavailable");
    const [written, answered] = ["written", ["answered", sound.thing]];
    expect(await marks(ada, photo.thing)).toEqual(["brought", "left", written, written, answered]);
    expect(await marks(bo, sound.thing)).toEqual(["brought", ["answers", photo.thing]]);

    // Torn while the bucket is away, it is closed to everyone at once, and erased once the bucket is back.
    expect(await move(ada.token, "pickup", photo.thing)).toBe(200);
    // The first ask only warns, and a warning of one thing confirms no other.
    const warned = await tool("tear", { token: ada.token, target: photo.thing });
    expect(warned.outcome).toMatchObject({
      code: "confirmation-required",
      reason: expect.stringContaining("erased"),
      confirm: expect.any(String),
    });
    expect((await play(ada, photo.thing)).media.words).toBe(TOLD);
    const other = await bring(ada, "photo");
    const { confirm } = warned.outcome;
    const mistaken = { token: ada.token, target: other.thing, confirm };
    expect((await tool("tear", mistaken)).outcome.code).toBe("invalid-input");
    const collect = async () => {
      const asked = { version: 1, ...live.scope, uploadId: photo.uploadId };
      return (await (await post("/v1/runtime/media/collect", asked, ada.token)).json()) as Body;
    };
    expect((await collect()).words).toBe(WORDS);
    uploads.state.down = true;
    expect(await tear(ada, photo.thing)).toBe(200);
    const event = { version: 1, ...live.scope, event: seen.outcome.eventId };
    expect((await post("/v1/runtime/media/open", event, ada.token)).status).toBe(404);
    expect((await play(ada, photo.thing)).outcome.code).toBe("unplayable");
    uploads.state.down = false;
    expect(uploads.files.has(photo.item)).toBe(true);
    // Not even its sender gets the words by its upload, or the file the bucket still has by its item.
    expect(Object.keys(await collect())).toEqual(["upload"]);
    const own = { version: 1, ...live.scope, item: photo.item };
    expect((await post("/v1/runtime/media/file", own, ada.token)).status).toBe(404);
    await catchUp();
    expect(uploads.files.has(photo.item)).toBe(false);
    const kept = `SELECT state||coalesce(words,'') FROM clockgrove.media_items WHERE item_id='${photo.item}'`;
    expect([await sql(kept), await sql(writings)]).toEqual(["erased", "0"]);
    expect(await sql("SELECT count(*) FROM clockgrove.player_media_removals")).toBe("0");
    const { causes } = await tool("provenance", { token: ada.token, target: photo.thing });
    expect(causes.at(-1)).toMatchObject({
      category: "torn",
      by: { id: ada.personaId, name: "You" },
    });
    // With the bucket there, tearing has erased the file before it answers.
    const once = { token: ada.token, target: other.thing };
    const { outcome } = await tool("tear", once);
    const torn = await tool("tear", { ...once, confirm: outcome.confirm });
    await catchUp();
    expect([torn.outcome.status, uploads.files.has(other.item)]).toEqual(["committed", false]);

    // Deleting the photo leaves its answer whole, which names it no more.
    await tool("play_media_delete", { token: ada.token, thingId: photo.thing });
    expect(await move(bo.token, "drop", sound.thing)).toBe(200);
    expect((await play(ada, sound.thing)).media.words).toBe(WORDS);
    expect(await marks(ada, sound.thing)).toEqual(["brought", "left"]);

    // A world of one's own has the same acts, over the same tools and HTTP.
    const cy = await tool("play_start", {});
    const di = await tool("play_join", { invitation: cy.invitation });
    const mine = { ...live.scope, ...cy.world };
    const [door, reel] = [await bring(cy, "photo"), await bring(di, "sound")];
    // What an undo takes back is off the photo, and still there for the town's moderators to judge.
    await sql(
      `INSERT INTO clockgrove.visitor_moderation_settings VALUES ('${tenantId}','${mine.worldId}','{oil}')
        ON CONFLICT (tenant_id, world_id) DO UPDATE SET terms = excluded.terms`,
    );
    expect((await write(cy, door.thing, OIL)).status).toBe("committed");
    const undone = await tool("action", { token: cy.token, kind: "undo" });
    expect(undone.outcome.status).toBe("committed");
    expect((await write(cy, door.thing, LAMP)).status).toBe("committed");
    const { principalId } = live.owner;
    const queue = await sql(`BEGIN;
      SELECT set_config('app.tenant_id','${tenantId}',true), set_config('app.principal_id','${principalId}',true),
        set_config('app.caller_kind','person',true), set_config('app.authentication_method','issuer-token',true),
        set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["public_scene","conversation","operator_evidence"]}',true);
      SELECT string_agg(concat_ws(' ', item->>'text', item->>'flagged'), '; ')
        FROM clockgrove.visitor_moderation_queue('${tenantId}','${mine.worldId}',0) AS item;
      ROLLBACK`);
    expect(queue).toContain(`${OIL} true; ${LAMP} false`);
    expect(await move(cy.token, "drop", door.thing, mine)).toBe(200);
    const answer = { kind: "reply", target: door.thing, with: reel.thing };
    expect((await send(di.token, answer, mine)).status).toBe(200);
    expect((await play(di, door.thing)).media.words).toBe(`Written on it: “${LAMP}”\n${WORDS}`);
    expect(await move(di.token, "pickup", door.thing, mine)).toBe(200);
    expect(await tear(di, door.thing, mine)).toBe(200);
    expect((await play(di, door.thing)).outcome.code).toBe("unplayable");
    await catchUp();
    expect(uploads.files.has(door.item)).toBe(false);
    const linked = ["answered", reel.thing];
    expect(await marks(di, door.thing)).toEqual(["brought", "left", "written", linked, "torn"]);
    expect(await marks(di, reel.thing)).toEqual(["brought", ["answers", door.thing]]);
  });
}, 120_000);
