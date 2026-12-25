// test-tier: 0
// test-seconds: 20
// test-claim: Whoever finds a photo or recording opens it over /mcp, in the shared space and a private game: its words
//  always, its file only in the answer to their own request while it is kept, and who left it and when.
// Issue 1931. Real dev:world: PostgreSQL, workerd, HTTP and /mcp; the desk is a loopback stand-in.
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/contracts";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it, onTestFinished } from "vitest";
import { visitorRequest } from "../../../packages/client/src/index.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import { type LocalDatabaseFixture, type LocalWorldReady, runLocalWorld } from "../local/world.js";
import { eventClient, poster } from "./guest-shared-world.js";
import { standInDesk } from "./media-desk-stand-in.js";

const LIGHTHOUSE = path.resolve(
  import.meta.dirname,
  "../../../examples/world-packs/shared-lighthouse",
);
const VISITORS = "policies/visitors.json";
const DOOR = "A red door with the number nine.";
/** Longer than one perception carries, so only the opened thing itself has the end. */
const WORDS = `${DOOR} ${"It is red. ".repeat(400)}Correction: the number is six.`;
const PAINTED = "A ship under two moons.";
const TAPED = "The tide comes at seven.";

/** The lighthouse with a photograph and a cassette of its author's, and a dark gallery. */
async function lighthouse(): Promise<string> {
  const pack = await mkdtemp(path.join(tmpdir(), "media-open-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  await cp(LIGHTHOUSE, pack, { recursive: true });
  const file = path.join(pack, "resources", VISITORS);
  const policy = decodeResource(await readFile(file), VISITORS) as {
    entities: { id: string }[];
    spaces: { id: string }[];
  };
  const media: Record<string, object> = {
    "beacon.lamp": {
      media: { kind: "photograph", description: PAINTED, assetId: "beacon.two-moons" },
    },
    "beacon.larder": {
      media: { kind: "recording", transcript: TAPED, playerId: "beacon.cistern" },
    },
    "beacon.cistern": { discoverBy: "touch" },
  };
  const bytes = encodeResource({
    ...policy,
    entities: policy.entities.map((item) => ({ ...item, ...media[item.id] })),
    spaces: policy.spaces.map((space) =>
      space.id === "beacon.upper" ? { ...space, dark: true } : space,
    ),
    game: { points: [], win: { kind: "moved", spaceId: "beacon.tower" }, visitors: { maximum: 2 } },
    allowedMedia: ["picture", "voice"],
    guestMedia: ["picture", "voice"],
    mobility: {
      archetypes: [],
      acceptsGifts: [],
      bindings: [
        {
          policyId: "beacon.hands",
          policyVersion: "1",
          scopeType: "world",
          scopeId: "clockgrove.shared-lighthouse",
          rules: { drop: "allow", moveWithinSpace: "allow", crossSpace: "allow" },
        },
      ],
    },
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

// biome-ignore lint/suspicious/noExplicitAny: answers are read by the shape each assertion expects.
type Body = Record<string, any>;

it("lets whoever finds a photo or recording open it, in words always and as the file only to their own credential", async () => {
  const desk = await standInDesk(() => WORDS);
  onTestFinished(desk.close);
  const settings = JSON.parse(desk.settings.MEDIA_DESK);
  const pack = await lighthouse();
  const logged: string[] = [];
  const answers: string[] = [];
  const games = await mkdtemp(path.join(tmpdir(), "media-open-games-"));
  onTestFinished(() => rm(games, { recursive: true, force: true }));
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
        onRuntimeLog: (line) => logged.push(line),
        mediaDesk: {
          desk: settings,
          signingKey: JSON.parse(desk.settings.MEDIA_DESK_SIGNING_JWK),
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
    const { client } = eventClient("media-open-guest");
    let caching: string | null = null;
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${live.origin}/mcp`), {
        fetch: async (url, init) => {
          const response = await fetch(url, init);
          caching = response.headers.get("cache-control");
          return response;
        },
      }),
    );
    onTestFinished(() => client.close());
    /** The picture or sound the last answer carried beside its text. */
    let carried: Body | undefined;
    const tool = async (name: string, args: Body): Promise<Body> => {
      const result = await client.callTool({ name, arguments: args });
      const [first, ...more] = result.content as { type: string; text: string }[];
      carried = more.find(({ type }) => type !== "text");
      answers.push(JSON.stringify(result));
      return JSON.parse(first!.text);
    };
    const PHOTO = { type: "image", mimeType: "image/jpeg", data: btoa("a photo") };
    const NOTHING = {
      error: "media_not_opened",
      reason: expect.stringContaining("nothing to open"),
    };

    // In the shared space Ada brings a photo and puts it down; Bo finds it.
    const ada = await tool("shared_join", {});
    const bo = await tool("shared_join", {});
    const { version } = (await tool("shared_media", { token: ada.token })).notice;
    const page = await tool("shared_media_page", {
      token: ada.token,
      kind: "photo",
      agree: version,
    });
    const item = await desk.upload(page.pageUrl, "a photo", "door.jpg");
    await tool("shared_media_bring", { token: ada.token, ticketId: page.ticketId });
    const { thingId } = (await tool("shared_bring", { token: ada.token, item })).outcome;

    // In Ada's hands it is out of Bo's reach, and the refusal gives nothing of it away.
    const held = await tool("shared_play", { token: bo.token, target: thingId });
    expect(held.outcome).toEqual({
      status: "refused",
      code: "unknown-target",
      reason: "Try listening or feeling around here.",
    });
    expect(held).not.toHaveProperty("media");

    const post = poster(live.origin);
    const scope = live.scope;
    const known = (await (
      await post("/v1/runtime/visitors/context", { version: 1, ...scope }, ada.token)
    ).json()) as Body;
    const drop = { kind: "mobility", action: { kind: "drop", objectId: thingId } };
    const { body } = visitorRequest(scope as never, known as never, drop as never);
    // The client's own commands leave nothing down yet, so the revision a move needs is added here.
    const command = decodeCanonicalNode(body.command) as Body;
    command.expected = { partitionRevision: BigInt(known.partitionRevision) };
    const dropping = { ...body, command: encodeCanonicalNode(command) };
    expect((await post("/v1/runtime/commands", dropping, ada.token)).status).toBe(200);

    // An app that shows pictures gets the picture in the answer; one that can't, the words.
    const play = { token: bo.token, target: thingId, key: "open-1" };
    const shown = await tool("shared_play", { ...play, presents: "pictures" });
    expect(shown.perceived).toEqual([expect.stringContaining(DOOR)]);
    expect(shown.media).toEqual({ kind: "picture", words: WORDS, file: "attached" });
    expect(carried).toEqual(PHOTO);
    expect(caching).toBe("private, no-store");
    // The world asked the desk for that one item, for Bo, in a request that dies in five minutes.
    const [asked] = desk.asked as Body[];
    expect(asked).toMatchObject({ item, exp: asked!.iat + 300 });
    const inWords = await tool("shared_play", play);
    expect(inWords.perceived).toEqual(shown.perceived);
    expect(inWords.media).toEqual({
      kind: "picture",
      words: WORDS,
      reason: expect.stringContaining("Your app can't show this kind of media"),
    });
    expect(carried).toBeUndefined();
    expect(desk.asked).toHaveLength(1);

    // Ada perceives that it was shown; she can't open Bo's play as her own.
    expect((await tool("shared_wait", { token: ada.token })).perceived).toContain(
      shown.perceived[0],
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
    const small = desk.files.get(item)!;
    desk.files.set(item, { ...small, bytes: Buffer.alloc(3_750_001) });
    const large = await tool("shared_play", { ...play, presents: "pictures" });
    expect(large.media).toEqual({
      kind: "picture",
      words: WORDS,
      reason: expect.stringContaining("too large"),
    });
    expect(carried).toBeUndefined();
    // Deleted at the desk before the world hears of it: no line of the answer has its words, in a
    // repeat or in a new play whose answer also tells of Ada's.
    desk.files.delete(item);
    const unheard = await tool("shared_play", { ...play, presents: "pictures" });
    expect(unheard.media).toEqual({ reason: NOTHING.reason });
    expect(unheard.perceived).toHaveLength(1);
    expect(JSON.stringify(unheard)).not.toContain(DOOR);
    await tool("shared_play", { token: ada.token, target: thingId });
    const both = await tool("shared_play", { ...play, key: "open-2", presents: "pictures" });
    expect(both.items.filter(({ category }: Body) => category === "brought")).toHaveLength(2);
    expect(JSON.stringify(both)).not.toContain(DOOR);
    desk.files.set(item, small);
    // Bo's own play gives its words though the feed has long given it to them.
    const opened = async () =>
      (await (await post("/v1/runtime/media/open", theirs, bo.token)).json()) as Body;
    const openable = { kind: "picture", words: WORDS, file: true };
    expect(await opened()).toEqual(openable);

    // Under a yes to a notice that never said finders open the file, Bo has the words alone.
    const sql = (statement: string) =>
      database.psqlQuery(fixture.tools, fixture.environment, statement);
    await sql("UPDATE clockgrove.media_desk_consents SET finders_open=false");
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
    expect((await tool("shared_play", { ...play, presents: "pictures" })).media).toEqual(unshared);
    expect(carried).toBeUndefined();
    expect(await get(ada.token, mineToo)).toEqual(FILE);
    expect((await post("/v1/runtime/media/consent", agree, ada.token)).status).toBe(200);
    expect(await get(bo.token)).toEqual(FILE);

    // Who left it and when, from the world's own events.
    const left = await tool("shared_who_left", { token: bo.token, target: thingId });
    const by = { id: ada.personaId, name: expect.stringMatching(/^Guest /u) };
    expect(left).toMatchObject({ by, at: expect.stringMatching(/^Day \d+ \d\d:\d\d$/u) });
    expect(left.text).toMatch(/^Guest \S+ put .* down on Day /u);
    expect(left.causes.map(({ category }: Body) => category)).toEqual(["brought", "left"]);
    expect(JSON.stringify(left)).not.toContain(DOOR);

    // The author's own picture opens too, and its placing is the author's; the cassette needs a player.
    const lamp = { token: bo.token, target: "beacon.lamp" };
    const painted = await tool("shared_play", { ...lamp, presents: "both" });
    expect(painted.perceived).toEqual([expect.stringContaining(PAINTED)]);
    expect(painted.media).toEqual({
      kind: "picture",
      words: PAINTED,
      assetId: "beacon.two-moons",
    });
    expect(await tool("shared_who_left", lamp)).toMatchObject({ by: null, at: null, causes: [] });
    const tape = await tool("shared_play", { token: bo.token, target: "beacon.larder" });
    expect(tape.outcome).toMatchObject({ status: "refused", code: "no-player" });
    expect(JSON.stringify(tape)).not.toContain(TAPED);

    // With the desk away the words still come; from another room, nothing does.
    desk.state.down = true;
    const away = await tool("shared_play", {
      token: bo.token,
      target: thingId,
      presents: "pictures",
    });
    desk.state.down = false;
    expect(away.perceived).toEqual(shown.perceived);
    expect(away.media.reason).toContain("can't be opened just now");
    await tool("shared_go", { token: bo.token, exit: "north" });
    for (const name of ["shared_play", "shared_who_left"]) {
      const far = await tool(name, { token: bo.token, target: thingId });
      expect(far.outcome?.code ?? far.error).toBe("unknown-target");
      expect(JSON.stringify(far)).not.toContain(DOOR);
    }

    // Deleted, the play opens nothing more, for anyone.
    await tool("shared_media_delete", { token: ada.token, thingId });
    expect(await get(bo.token)).toEqual({ status: 404, ...NOTHING });
    expect(await get(ada.token, mineToo)).toEqual({ status: 404, ...NOTHING });
    expect((await tool("shared_play", { ...play, presents: "pictures" })).media).toEqual({
      reason: expect.stringContaining("nothing to open here now"),
    });
    expect(carried).toBeUndefined();

    // A private game answers the same: Cy brings one and leaves it, Di finds it.
    const start = await tool("start_game", { name: "Cy" });
    const cy = { gameId: start.gameId, token: start.token };
    const { invitation } = await tool("invite", cy);
    const di = { ...cy, token: (await tool("join_game", { invitation, name: "Di" })).token };
    const act = (who: Body, action: Body, more: Body = {}) =>
      tool("act", { ...who, action, ...more });
    const terms = (await tool("game_media", cy)).notice;
    const link = await tool("game_media_page", { ...cy, kind: "photo", agree: terms.version });
    const mine = await desk.upload(link.pageUrl, "a photo", "door.jpg");
    await tool("game_media_bring", { ...cy, ticketId: link.ticketId });
    const [print] = (await act(cy, { kind: "bring", item: mine })).inventory;
    const view = { kind: "play", objectId: print.id };
    expect((await act(di, view, { presents: "both" })).refusal.code).toBe("unknown-target");

    // In the dark gallery it can't be made out, by whoever holds it either.
    await act(cy, { kind: "move", exit: "north" });
    const dark = await act(cy, view, { presents: "both" });
    expect(dark).toMatchObject({ refusal: { code: "too-dark" } });
    expect(JSON.stringify(dark)).not.toContain(DOOR);
    await act(cy, { kind: "move", exit: "south" });
    await act(cy, { kind: "drop", objectId: print.id });

    const seen = await act(di, view, { presents: "both" });
    const file = "attached";
    expect(seen.media).toMatchObject({ words: WORDS, file });
    expect(carried).toEqual(PHOTO);
    expect(caching).toBe("private, no-store");
    // Asked again after another act, as when the first answer was lost: all the words, no file.
    await act(di, view, { key: "lost" });
    expect((await act(di, { kind: "move", exit: "north" })).refusal).toBeUndefined();
    for (const presents of ["text", "both"]) {
      const again = await act(di, view, { key: "lost", presents });
      expect(again.media).toMatchObject({ words: WORDS, reason: expect.any(String) });
      expect(again.media).not.toHaveProperty("file");
      expect(carried).toBeUndefined();
    }
    await act(di, { kind: "move", exit: "south" });
    // Deleted at the desk before the game hears of it, a repeat holds none of its words.
    await act(di, view, { key: "unheard" });
    const kept = desk.files.get(mine)!;
    desk.files.delete(mine);
    const missing = await act(di, view, { key: "unheard", presents: "both" });
    expect(missing.media.reason).toContain("nothing to open here now");
    expect(JSON.stringify(missing)).not.toContain(DOOR);
    desk.files.set(mine, kept);
    // Cy's own by its item; Di has no such item, and nobody opens it without a credential.
    const game = async (who: Body | undefined, body: Body) => {
      const response = await fetch(`${live.origin}/v1/private-games/${cy.gameId}/media/file`, {
        method: "POST",
        ...(who && { headers: { authorization: `Bearer ${who.token}` } }),
        body: JSON.stringify({ version: 1, presents: "pictures", ...body }),
      });
      return [response.status, response.headers.get("cache-control"), await response.text()];
    };
    expect(await game(cy, { item: mine })).toEqual([200, "private, no-store", "a photo"]);
    expect((await game(di, { item: mine }))[0]).toBe(404);
    expect((await game(cy, { thing: print.id }))[0]).toBe(404);
    expect((await game(undefined, { item: mine }))[0]).toBe(401);
    expect((await act(di, view)).media).toMatchObject({
      words: WORDS,
      reason: expect.stringContaining("Your app can't show this kind of media"),
    });
    const feed = async () => {
      const response = await fetch(`${live.origin}/v1/private-games/${cy.gameId}/perceptions`, {
        headers: { authorization: `Bearer ${cy.token}` },
      });
      return ((await response.json()) as Body).perceptions;
    };
    expect((await feed()).map(({ perception }: Body) => perception)).toContainEqual(
      expect.objectContaining({
        kind: "media",
        words: expect.stringMatching(/^A red door .*…$/u),
        text: expect.stringMatching(/^Di /u),
      }),
    );
    // Once Cy takes back their yes, Di has the words alone, and Cy still opens their own.
    const consent = (agreed: unknown) =>
      fetch(`${live.origin}/v1/private-games/${cy.gameId}/media/consent`, {
        method: "POST",
        headers: { authorization: `Bearer ${cy.token}` },
        body: JSON.stringify({ version: 1, agree: agreed }),
      });
    expect((await consent(false)).status).toBe(200);
    expect((await act(di, view, { presents: "both" })).media).toMatchObject({
      words: WORDS,
      reason: expect.stringContaining("no file"),
    });
    expect(carried).toBeUndefined();
    expect((await act(cy, view, { presents: "both" })).media).toMatchObject({ words: WORDS, file });
    expect(carried).toEqual(PHOTO);
    expect((await consent(terms.version)).status).toBe(200);
    const who = await tool("why", { ...di, thing: print.id });
    expect(who).toMatchObject({ by: { name: "Cy" }, text: expect.stringMatching(/^Cy put /u) });
    expect(who.causes).toMatchObject([
      { kind: "brought", by: { name: "Cy" } },
      { kind: "left", by: { name: "Cy" }, turn: who.turn },
    ]);

    const own = await act(di, { kind: "play", objectId: "beacon.lamp" }, { presents: "pictures" });
    expect(own.media).toMatchObject({ words: PAINTED, assetId: "beacon.two-moons" });
    expect(own.media).not.toHaveProperty("reason");
    // Cy was granted pictures too, so the feed names the author's file.
    expect((await feed()).at(-1).perception).toMatchObject({
      words: PAINTED,
      assetId: "beacon.two-moons",
    });
    expect(await tool("why", { ...di, thing: "beacon.lamp" })).toMatchObject({ by: null });
    const mute = await act(di, { kind: "play", objectId: "beacon.larder" });
    expect(mute.refusal.code).toBe("no-player");

    await act(di, view, { presents: "both", key: "last" });
    await tool("game_media_delete", { ...cy, thingId: print.id });
    expect((await game(cy, { item: mine }))[0]).toBe(404);
    const after = await act(di, view, { presents: "both", key: "last" });
    expect(after.media.reason).toContain("nothing to open here now");
    expect(JSON.stringify(after)).not.toContain(DOOR);
    expect(carried).toBeUndefined();

    // Nothing the journey answered or logged is an address that gives a file to whoever has it.
    desk.files.set(item, small);
    desk.files.set(mine, small);
    expect(logged.length).toBeGreaterThan(0);
    const said = [...answers, ...logged].join("\n");
    const urls = new Set(said.match(/https?:\/\/[^\s"'\\<>]+/gu));
    expect(urls).toContain(new URL(page.pageUrl).href);
    for (const url of urls)
      if (new URL(url).hostname === "127.0.0.1")
        for (const method of ["GET", "POST"])
          expect(await (await fetch(url, { method })).text()).not.toContain("a photo");
    expect(said).not.toMatch(/\/file\b|media-file/u);
  });
}, 60_000);
