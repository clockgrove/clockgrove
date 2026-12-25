// test-tier: 0
// test-seconds: 20
// test-claim: Whoever holds a brought photo or recording writes on it, tears it up for good or answers it with their
//  own, over /mcp and HTTP, in the shared world and a private one, and the world tells each finder so.
// Issue 1932. Real dev:world: PostgreSQL, workerd, HTTP and /mcp; the desk is a loopback stand-in.
import { expect, it } from "vitest";
import { type Body, lighthouseWorld } from "./lighthouse-world.js";

const WORDS = "A red door with the number nine.";
const LAMP = "Look behind the lamp.";
const OIL = "Bring oil.";
const TOLD = `Written on it: “${LAMP}”\nWritten on it: “${OIL}”\n${WORDS}`;
const CARD = "my card is 4111 1111 1111 1111";

it("lets a holder write on, tear up and answer what was left, for every finder to know", async () => {
  await lighthouseWorld(WORDS, async ({ live, desk, sql, catchUp, tool, post, send, move }) => {
    const [ada, bo] = [await tool("shared_join", {}), await tool("shared_join", {})];
    const { notice } = await tool("shared_media", { token: ada.token });
    expect(notice.seenBy).toContain("write on it, tear it up or answer it");
    expect(notice.deleting).toContain("can't be brought back");
    const bring = async ({ token }: Body, kind: string) => {
      const page = await tool("shared_media_page", { token, kind, agree: notice.version });
      const item = await desk.upload(page.pageUrl, kind, `door.${kind}`);
      await tool("shared_media_bring", { token, ticketId: page.ticketId });
      return { item, thing: (await tool("shared_bring", { token, item })).outcome.thingId };
    };
    const write = async ({ token }: Body, target: string, text: string, key?: string) =>
      (await tool("shared_write", { token, target, text, ...(key && { key }) })).outcome;
    /** What was done to a thing, and the other thing each link names. */
    const marks = async ({ token }: Body, target: string) =>
      (await tool("shared_who_left", { token, target })).causes.map((cause: Body) =>
        cause.thing ? [cause.category, cause.thing.id] : cause.category,
      );
    const play = ({ token }: Body, target: string) => tool("shared_play", { token, target });

    // In its maker's hands nobody else reaches it; left, only whoever picks it up changes it.
    const photo = await bring(ada, "photo");
    expect((await write(bo, photo.thing, LAMP)).code).toBe("unknown-target");
    expect(await move(ada.token, "drop", photo.thing)).toBe(200);
    expect((await write(bo, photo.thing, LAMP)).code).toBe("not-held");
    expect(await move(bo.token, "pickup", photo.thing)).toBe(200);

    // The words are checked as speech is, and what is refused is kept nowhere.
    expect((await write(bo, photo.thing, CARD)).status).toBe("refused");
    expect((await write(bo, "beacon.lamp", LAMP)).code).toMatch(/not-media|unknown-target/u);
    const forged = { kind: "write", target: photo.thing, writing: "0".repeat(64) };
    expect((await send(bo.token, forged)).status).toBe(400);
    const writings = "SELECT count(*) FROM clockgrove.media_writings";
    expect(await sql(writings)).toBe("0");
    // One key, or one command's bytes, writes once.
    for (const _ of [1, 2])
      expect((await write(bo, photo.thing, LAMP, "w")).status).toBe("committed");
    const second = await send(bo.token, { kind: "write", target: photo.thing, text: OIL });
    expect([second.status, (await second.again()).status]).toEqual([200, 200]);
    expect(await sql(writings)).toBe("2");

    // Whoever looks later reads them, in the feed and in what they open; the journal never holds them.
    expect(await move(bo.token, "drop", photo.thing)).toBe(200);
    const seen = await play(ada, photo.thing);
    expect(seen.media.words).toBe(TOLD);
    expect(seen.perceived.join()).toContain(LAMP);
    const journal = `SELECT count(*) FROM clockgrove.command_receipts AS r LEFT JOIN clockgrove.events AS e
      USING (tenant_id,command_id) WHERE concat(convert_from(r.command_bytes,'UTF8'),r::text,e::text) ~ '${LAMP}|${OIL}'`;
    expect(await sql(journal)).toBe("0");

    // Bo answers with a recording of their own, and either one says so.
    const sound = await bring(bo, "sound");
    const reply = async (target: string) =>
      (await tool("shared_reply", { token: bo.token, target, with: sound.thing })).outcome;
    expect((await reply(sound.thing)).code).toBe("same-object");
    expect((await reply(photo.thing)).status).toBe("committed");
    expect((await reply(photo.thing)).code).toBe("unavailable");
    const [written, answered] = ["written", ["answered", sound.thing]];
    expect(await marks(ada, photo.thing)).toEqual(["brought", "left", written, written, answered]);
    expect(await marks(bo, sound.thing)).toEqual(["brought", ["answers", photo.thing]]);

    // Torn while the desk is away, it is closed to everyone at once, and erased once the desk is back.
    expect(await move(ada.token, "pickup", photo.thing)).toBe(200);
    desk.state.down = true;
    expect((await send(ada.token, { kind: "tear", target: photo.thing })).status).toBe(200);
    const event = { version: 1, ...live.scope, event: seen.outcome.eventId };
    expect((await post("/v1/runtime/media/open", event, ada.token)).status).toBe(404);
    expect((await play(ada, photo.thing)).outcome.code).toBe("unplayable");
    desk.state.down = false;
    expect(desk.files.has(photo.item)).toBe(true);
    await catchUp();
    expect(desk.files.has(photo.item)).toBe(false);
    const kept = `SELECT state||coalesce(words,'') FROM clockgrove.media_desk_items WHERE item_id='${photo.item}'`;
    expect([await sql(kept), await sql(writings)]).toEqual(["erased", "0"]);
    expect(await sql("SELECT count(*) FROM clockgrove.media_desk_gone")).toBe("0");
    const { causes } = await tool("shared_who_left", { token: ada.token, target: photo.thing });
    expect(causes.at(-1)).toMatchObject({
      category: "torn",
      by: { id: ada.personaId, name: "You" },
    });
    // With the desk there, tearing has erased the file before it answers.
    const other = await bring(ada, "photo");
    const tear = await tool("shared_tear", { token: ada.token, target: other.thing });
    expect([tear.outcome.status, desk.files.has(other.item)]).toEqual(["committed", false]);

    // Deleting the photo leaves its answer whole, which names it no more.
    await tool("shared_media_delete", { token: ada.token, thingId: photo.thing });
    expect(await move(bo.token, "drop", sound.thing)).toBe(200);
    expect((await play(ada, sound.thing)).media.words).toBe(WORDS);
    expect(await marks(ada, sound.thing)).toEqual(["brought", "left"]);

    // A world of one's own has the same acts, over the same tools and HTTP.
    const cy = await tool("start_world", { key: "mine" });
    const di = await tool("enter_world", { invitation: cy.invitation });
    const mine = { ...live.scope, ...cy.world };
    const [door, reel] = [await bring(cy, "photo"), await bring(di, "sound")];
    expect((await write(cy, door.thing, LAMP)).status).toBe("committed");
    expect(await move(cy.token, "drop", door.thing, mine)).toBe(200);
    const answer = { kind: "reply", target: door.thing, with: reel.thing };
    expect((await send(di.token, answer, mine)).status).toBe(200);
    expect((await play(di, door.thing)).media.words).toBe(`Written on it: “${LAMP}”\n${WORDS}`);
    expect(await move(di.token, "pickup", door.thing, mine)).toBe(200);
    expect((await send(di.token, { kind: "tear", target: door.thing }, mine)).status).toBe(200);
    expect((await play(di, door.thing)).outcome.code).toBe("unplayable");
    expect(desk.files.has(door.item)).toBe(false);
    const linked = ["answered", reel.thing];
    expect(await marks(di, door.thing)).toEqual(["brought", "left", "written", linked, "torn"]);
    expect(await marks(di, reel.thing)).toEqual(["brought", ["answers", door.thing]]);
  });
}, 60_000);
