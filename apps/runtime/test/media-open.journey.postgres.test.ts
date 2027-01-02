// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 20
// test-claim: Whoever finds a photo or recording opens it over /mcp, in the shared space and a private world: its words
//  always, its file only in the answer to their own request while it is kept, and who left it and when.
// Issue 1931. Real dev:world: PostgreSQL, workerd, HTTP and /mcp; recorded check slot and bucket.
import { expect, it } from "vitest";
import { decodeVisitorReceipt, type VisitorAction } from "../../../packages/client/src/index.js";
import { type Body, lighthouseWorld, PAINTED, TAPED } from "./lighthouse-world.js";

const DOOR = "A red door with the number nine.";
/** Longer than one perception carries, so only the opened thing itself has the end. */
const WORDS = `${DOOR} ${"It is red. ".repeat(400)}Correction: the number is six.`;

it("lets whoever finds a photo or recording open it, in words always and as the file only to their own credential", async () => {
  await lighthouseWorld(WORDS, async ({ live, uploads, sql, logged, answers, last, ...world }) => {
    const { tool, post, move } = world;
    const PHOTO = { type: "image", mimeType: "image/jpeg", data: btoa("a photo") };
    const NOTHING = {
      error: "media_not_opened",
      reason: expect.stringContaining("nothing to open"),
    };

    // In the shared space Ada brings a photo and puts it down; Bo finds it.
    const ada = await tool("play_join", {});
    const bo = await tool("play_join", {});
    const { version } = (await tool("play_media", { token: ada.token })).notice;
    const photo = { kind: "photo", upload: btoa("a photo") };
    const sent = await tool("play_media_send", { token: ada.token, agree: version, ...photo });
    const { item } = sent.upload;
    const { thingId } = (await tool("bring", { token: ada.token, item })).outcome;

    // In Ada's hands it is out of Bo's reach, and the refusal gives nothing of it away.
    const held = await tool("play", { token: bo.token, target: thingId });
    expect(held.outcome).toEqual({
      status: "refused",
      code: "unknown-target",
      reason: "Try listening or feeling around here.",
    });
    expect(held).not.toHaveProperty("media");

    const scope = live.scope;
    expect(await move(ada.token, "drop", thingId)).toBe(200);

    const adaName =
      "Guest " + ada.personaId.slice("persona-guest-".length, "persona-guest-".length + 6);
    expect((await tool("wait", { token: bo.token })).perceived).toEqual([
      `${adaName} brings Print.`,
      `${adaName} drops Print.`,
    ]);

    // An app that shows pictures gets the picture in the answer; one that can't, the words.
    const play = { token: bo.token, target: thingId, key: "open-1" };
    const shown = await tool("play", { ...play, presents: "pictures" });
    expect(shown.perceived).toEqual([expect.stringContaining(DOOR)]);
    expect(shown.media).toEqual({ kind: "picture", words: WORDS, file: "attached" });
    expect(last.carried).toEqual(PHOTO);
    expect(last.caching).toBe("private, no-store");
    expect(uploads.asked).toEqual([item]);
    const inWords = await tool("play", play);
    expect(inWords.perceived).toEqual(shown.perceived);
    expect(inWords.media).toEqual({
      kind: "picture",
      words: WORDS,
      reason: expect.stringContaining("Your app can't show this kind of media"),
    });
    expect(last.carried).toBeUndefined();
    expect(uploads.asked).toHaveLength(1);

    // Ada perceives that it was shown; she can't open Bo's play as her own.
    expect((await tool("wait", { token: ada.token })).perceived).toContain(
      shown.perceived[0].replace(
        "A photograph shows:",
        `Guest ${bo.personaId.slice(14, 20)} shows a photograph:`,
      ),
    );
    const theirs = { version: 1, ...scope, event: shown.outcome.eventId, presents: "pictures" };
    const get = async (token: string, body: Body = theirs) => {
      const response = await post("/v1/runtime/media/file", body, token);
      const type = response.headers.get("content-type");
      const text = await response.text();
      if (type !== "image/jpeg") answers.push(text);
      return type === "image/jpeg"
        ? { status: response.status, text, cache: response.headers.get("cache-control") }
        : { status: response.status, ...(JSON.parse(text) as Body) };
    };
    const FILE = { status: 200, text: "a photo", cache: "private, no-store" };
    // The same request opens the file with Bo's own credential and no other, each time anew.
    expect(await get(bo.token)).toEqual(FILE);
    expect(await get(bo.token)).toEqual(FILE);
    for (const path of ["open", "file"])
      expect((await post(`/v1/runtime/media/${path}`, theirs, ada.token)).status).toBe(404);
    expect(await get(ada.token)).toEqual({ status: 404, ...NOTHING });
    expect((await get("none")).status).toBe(401);
    const bare = await fetch(`${live.origin}/v1/runtime/media/file`, {
      method: "POST",
      body: JSON.stringify(theirs),
    });
    expect(bare.status).toBe(401);
    // Ada opens what she brought by its item; to Bo it is nothing.
    const mineToo = { version: 1, ...scope, item, presents: "pictures" };
    expect(await get(ada.token, mineToo)).toEqual(FILE);
    expect(await get(bo.token, mineToo)).toEqual({ status: 404, ...NOTHING });
    // An app that says it shows no pictures is given none.
    expect((await get(bo.token, { ...theirs, presents: "text" })).status).toBe(403);
    // A file too large for a tool's answer comes in words, with why.
    const small = uploads.files.get(item)!;
    uploads.files.set(item, { ...small, bytes: Buffer.alloc(3_750_001) });
    const large = await tool("play", { ...play, presents: "pictures" });
    expect(large.media).toEqual({
      kind: "picture",
      words: WORDS,
      reason: expect.stringContaining("too large"),
    });
    expect(last.carried).toBeUndefined();
    // Deleted in the bucket before the world hears of it: no line of the answer has its words, in a
    // repeat or in a new play whose answer also tells of Ada's.
    uploads.files.delete(item);
    const unheard = await tool("play", { ...play, presents: "pictures" });
    expect(unheard.media).toEqual({ reason: NOTHING.reason });
    expect(unheard.perceived).toHaveLength(1);
    expect(JSON.stringify(unheard)).not.toContain(DOOR);
    await tool("play", { token: ada.token, target: thingId });
    const both = await tool("play", { ...play, key: "open-2", presents: "pictures" });
    expect(both.items.filter(({ category }: Body) => category === "brought")).toHaveLength(2);
    expect(JSON.stringify(both)).not.toContain(DOOR);
    uploads.files.set(item, small);
    // Bo's own play gives its words though the feed has long given it to them.
    const opened = async () =>
      (await (await post("/v1/runtime/media/open", theirs, bo.token)).json()) as Body;
    const openable = { kind: "picture", words: WORDS, file: true };
    expect(await opened()).toEqual(openable);

    // Under a yes to a notice that never said finders open the file, Bo has the words alone.
    await sql("UPDATE clockgrove.media_consents SET finders_open=false");
    const unshared = { kind: "picture", words: WORDS, reason: expect.stringContaining("no file") };
    expect(await opened()).toEqual(unshared);
    expect(await get(bo.token)).toMatchObject({ status: 403, error: "media_file_refused" });
    const agree = { version: 1, ...scope, agree: version };
    expect((await post("/v1/runtime/media/consent", agree, ada.token)).status).toBe(200);
    expect(await opened()).toEqual(openable);
    // Ada takes her yes back over the same route: nobody else opens the file, and she still does.
    const taken = { ...agree, agree: false };
    expect((await post("/v1/runtime/media/consent", taken, ada.token)).status).toBe(200);
    expect(await get(bo.token)).toMatchObject({ status: 403, error: "media_file_refused" });
    expect((await tool("play", { ...play, presents: "pictures" })).media).toEqual(unshared);
    expect(last.carried).toBeUndefined();
    expect(await get(ada.token, mineToo)).toEqual(FILE);
    expect((await post("/v1/runtime/media/consent", agree, ada.token)).status).toBe(200);
    expect(await get(bo.token)).toEqual(FILE);

    // Who left it and when, from the world's own events.
    const left = await tool("provenance", { token: bo.token, target: thingId });
    const by = { id: ada.personaId, name: expect.stringMatching(/^Guest /u) };
    expect(left).toMatchObject({ by, at: expect.stringMatching(/^Day \d+ \d\d:\d\d$/u) });
    expect(left.text).toMatch(/^Guest \S+ put .* down on Day /u);
    expect(left.causes.map(({ category }: Body) => category)).toEqual(["brought", "left"]);
    expect(JSON.stringify(left)).not.toContain(DOOR);

    // The author's own picture opens too, and its placing is the author's; the cassette needs a player.
    const lamp = { token: bo.token, target: "beacon.lamp" };
    const painted = await tool("play", { ...lamp, presents: "both" });
    expect(painted.perceived).toEqual([expect.stringContaining(PAINTED)]);
    expect(painted.media).toEqual({
      kind: "picture",
      words: PAINTED,
      assetId: "beacon.two-moons",
    });
    expect(await tool("provenance", lamp)).toMatchObject({ by: null, at: null, causes: [] });
    const tape = await tool("play", { token: bo.token, target: "beacon.larder" });
    expect(tape.outcome).toMatchObject({ status: "refused", code: "no-player" });
    expect(JSON.stringify(tape)).not.toContain(TAPED);

    // With the bucket away the words still come; from another room, nothing does.
    uploads.state.down = true;
    const away = await tool("play", {
      token: bo.token,
      target: thingId,
      presents: "pictures",
    });
    uploads.state.down = false;
    expect(away.perceived).toEqual(shown.perceived);
    expect(away.media.reason).toContain("can't be opened just now");
    await tool("go", { token: bo.token, exit: "north" });
    const far = await tool("play", { token: bo.token, target: thingId });
    expect(far.outcome.code).toBe("unknown-target");
    expect(JSON.stringify(far)).not.toContain(DOOR);
    // Outside reach, play_why returns the player's own notebook, never the live file.
    const remembered = await tool("play_why", { token: bo.token, thing: thingId });
    expect(remembered.entries).toContainEqual(
      expect.objectContaining({ kind: "perceived", text: shown.perceived[0] }),
    );
    expect(remembered).not.toHaveProperty("media");
    expect(last.carried).toBeUndefined();
    const stranger = await tool("play_join", {});
    await tool("go", { token: stranger.token, exit: "north" });
    const unknown = await tool("play_why", { token: stranger.token, thing: thingId });
    expect(JSON.stringify(unknown)).not.toContain(DOOR);

    // Deleted, the play opens nothing more, for anyone.
    await tool("play_media_delete", { token: ada.token, thingId });
    expect(await get(bo.token)).toEqual({ status: 404, ...NOTHING });
    expect(await get(ada.token, mineToo)).toEqual({ status: 404, ...NOTHING });
    expect((await tool("play", { ...play, presents: "pictures" })).media).toEqual({
      reason: expect.stringContaining("nothing to open here now"),
    });
    expect(last.carried).toBeUndefined();

    // Start from the same pack in a private world with two different visitors.
    const start = await tool("play_start", {});
    const privateScope = { ...scope, ...start.world };
    expect(privateScope.worldId).not.toBe(scope.worldId);
    const cy = { token: start.token };
    const joined = await tool("play_join", { invitation: start.invitation });
    const di = { token: joined.token };
    const terms = (await tool("play_media", cy)).notice;
    const passed = await tool("play_media_send", { ...cy, agree: terms.version, ...photo });
    const mine = passed.upload.item;
    const { thingId: print } = (await tool("bring", { ...cy, item: mine })).outcome;
    const view = (who: Body, more: Body = {}) => tool("play", { ...who, target: print, ...more });
    expect((await view(di, { presents: "both" })).outcome.code).toBe("unknown-target");

    const go = async (who: Body, exit: string) => {
      const answer = await tool("go", { ...who, exit });
      expect(answer.look.place.id).toBe(exit === "north" ? "beacon.upper" : "beacon.hall");
    };
    // In the dark gallery it can't be made out, by whoever holds it either.
    await go(cy, "north");
    const dark = await view(cy, { presents: "both" });
    expect(dark.outcome).toMatchObject({ status: "refused", code: "too-dark" });
    expect(JSON.stringify(dark)).not.toContain(DOOR);
    await go(cy, "south");
    expect(await move(cy.token, "drop", print, privateScope)).toBe(200);

    const seen = await view(di, { presents: "both" });
    const file = "attached";
    expect(seen.media).toMatchObject({ words: WORDS, file });
    expect(last.carried).toEqual(PHOTO);
    expect(last.caching).toBe("private, no-store");
    // Asked again after another act, as when the first answer was lost: the event remains Di's.
    const lost = await view(di, { key: "lost" });
    await go(di, "north");
    for (const presents of ["text", "both"]) {
      const again = await view(di, { key: "lost", presents });
      expect(again.outcome.eventId).toBe(lost.outcome.eventId);
      expect(again.media).toEqual({
        kind: "picture",
        words: WORDS,
        ...(presents === "both" ? { file } : { reason: expect.any(String) }),
      });
      expect(last.carried).toEqual(presents === "both" ? PHOTO : undefined);
    }
    await go(di, "south");
    // Deleted in the bucket before the world hears of it, a repeat holds none of its words.
    await view(di, { key: "unheard" });
    const kept = uploads.files.get(mine)!;
    uploads.files.delete(mine);
    const missing = await view(di, { key: "unheard", presents: "both" });
    expect(missing.media.reason).toContain("nothing to open here now");
    expect(JSON.stringify(missing)).not.toContain(DOOR);
    uploads.files.set(mine, kept);
    // Cy's own by its item; Di has no such item, and nobody opens it without a credential.
    const privateFile = async (who: Body | undefined, body: Body) => {
      const response = await fetch(`${live.origin}/v1/runtime/media/file`, {
        method: "POST",
        ...(who && { headers: { authorization: `Bearer ${who.token}` } }),
        body: JSON.stringify({ version: 1, ...privateScope, presents: "pictures", ...body }),
      });
      return [response.status, response.headers.get("cache-control"), await response.text()];
    };
    expect(await privateFile(cy, { item: mine })).toEqual([200, "private, no-store", "a photo"]);
    expect((await privateFile(di, { item: mine }))[0]).toBe(404);
    expect((await privateFile(cy, { event: seen.outcome.eventId }))[0]).toBe(404);
    expect((await privateFile(undefined, { item: mine }))[0]).toBe(401);
    expect((await view(di)).media).toMatchObject({
      words: WORDS,
      reason: expect.stringContaining("Your app can't show this kind of media"),
    });
    const feed = async () => (await tool("wait", cy)).perceived as string[];
    expect(await feed()).toContainEqual(
      expect.stringMatching(
        new RegExp(
          `^Guest ${joined.personaId.slice(14, 20)} shows a photograph: “A red door .*…”$`,
          "u",
        ),
      ),
    );
    // Once Cy takes back their yes, Di has the words alone, and Cy still opens their own.
    const consent = (agreed: unknown) =>
      fetch(`${live.origin}/v1/runtime/media/consent`, {
        method: "POST",
        headers: { authorization: `Bearer ${cy.token}` },
        body: JSON.stringify({ version: 1, ...privateScope, agree: agreed }),
      });
    expect((await consent(false)).status).toBe(200);
    expect((await view(di, { presents: "both" })).media).toMatchObject({
      words: WORDS,
      reason: expect.stringContaining("no file"),
    });
    expect(last.carried).toBeUndefined();
    expect((await view(cy, { presents: "both" })).media).toMatchObject({ words: WORDS, file });
    expect(last.carried).toEqual(PHOTO);
    expect((await consent(terms.version)).status).toBe(200);
    const who = await tool("play_why", { ...di, thing: print });
    expect(who).toMatchObject({
      by: { id: start.personaId, name: expect.stringMatching(/^Guest /u) },
      text: expect.stringMatching(/^Guest \S+ put .* down on Day /u),
      at: expect.stringMatching(/^Day \d+ \d\d:\d\d$/u),
    });
    expect(who.causes.map(({ category }: Body) => category)).toEqual(["brought", "left"]);

    const own = await tool("play", { ...di, target: "beacon.lamp", presents: "pictures" });
    expect(own.media).toMatchObject({ words: PAINTED, assetId: "beacon.two-moons" });
    expect(own.media).not.toHaveProperty("reason");
    expect(await feed()).toContainEqual(expect.stringContaining(PAINTED));
    expect(await tool("play_why", { ...di, thing: "beacon.lamp" })).toMatchObject({ by: null });
    const mute = await tool("play", { ...di, target: "beacon.larder" });
    expect(mute.outcome.code).toBe("no-player");

    await view(di, { presents: "both", key: "last" });
    await tool("play_media_delete", { ...cy, thingId: print });
    expect((await privateFile(cy, { item: mine }))[0]).toBe(404);
    const after = await view(di, { presents: "both", key: "last" });
    expect(after.media.reason).toContain("nothing to open here now");
    expect(JSON.stringify(after)).not.toContain(DOOR);
    expect(last.carried).toBeUndefined();

    // Nothing the journey answered or logged is an address that gives a file to whoever has it.
    uploads.files.set(item, small);
    uploads.files.set(mine, small);
    expect(logged.length).toBeGreaterThan(0);
    const said = [...answers, ...logged].join("\n");
    const urls = new Set(said.match(/https?:\/\/[^\s"'\\<>]+/gu));
    expect(said).not.toContain("https://factory/check");
    for (const url of urls)
      if (new URL(url).hostname === "127.0.0.1")
        for (const method of ["GET", "POST"])
          expect(await (await fetch(url, { method })).text()).not.toContain("a photo");
    expect(said).not.toMatch(/\/file\b|media-file/u);
  });
}, 60_000);

it("requires the bringer's current notice even when the previous one allowed finders", async () => {
  await lighthouseWorld(DOOR, async ({ tool, move, post, send, live, sql }) => {
    const act = async (token: string, action: VisitorAction) =>
      decodeVisitorReceipt(JSON.parse((await send(token, action)).text));
    const ada = await tool("play_join", {});
    const bo = await tool("play_join", {});
    const { version } = (await tool("play_media", { token: ada.token })).notice;
    const { upload } = await tool("play_media_send", {
      token: ada.token,
      agree: version,
      kind: "photo",
      upload: btoa("a photo"),
    });
    await act(ada.token, { kind: "bring", item: upload.item });
    const [thingId] = (await tool("scene", { token: ada.token })).inventory;
    expect(await move(ada.token, "drop", thingId)).toBe(200);
    await act(bo.token, { kind: "play", target: thingId });
    const { outcome } = await tool("play", { token: bo.token, target: thingId });
    const scope = { version: 1, ...live.scope };
    const request = { ...scope, event: outcome.eventId, presents: "pictures" };
    const file = () => post("/v1/runtime/media/file", request, bo.token);
    const open = async () => (await post("/v1/runtime/media/open", request, bo.token)).json();
    expect(await (await file()).text()).toBe("a photo");
    await sql("UPDATE clockgrove.media_consents SET notice=repeat('0',64) WHERE finders_open");
    expect(await open()).toEqual({
      kind: "picture",
      words: DOOR,
      reason: expect.stringContaining("no file"),
    });
    expect((await file()).status).toBe(403);
    expect(
      (await post("/v1/runtime/media/consent", { ...scope, agree: version }, ada.token)).status,
    ).toBe(200);
    expect(await open()).toEqual({ kind: "picture", words: DOOR, file: true });
    expect(await (await file()).text()).toBe("a photo");
  });
});
