// test-tier: 0
// test-seconds: 20
// test-claim: Whoever finds a photo or recording opens it over /mcp, in the shared space and a private game: its words
//  always, its file by a short link for that player only while it is kept, and who left it and when.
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

it("lets whoever finds a photo or recording open it, in words always and by a short link where the app can show it", async () => {
  const desk = await standInDesk(() => WORDS);
  onTestFinished(desk.close);
  const settings = JSON.parse(desk.settings.MEDIA_DESK);
  const pack = await lighthouse();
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
    await client.connect(new StreamableHTTPClientTransport(new URL(`${live.origin}/mcp`)));
    onTestFinished(() => client.close());
    const tool = async (name: string, args: Body): Promise<Body> => {
      const result = await client.callTool({ name, arguments: args });
      return JSON.parse((result.content as { text: string }[])[0]!.text);
    };
    const opens = async (url: string) => (await fetch(url)).status;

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

    // An app that shows pictures gets a link of its own for five minutes; one that can't, the words.
    const play = { token: bo.token, target: thingId, key: "open-1" };
    const shown = await tool("shared_play", { ...play, presents: "pictures" });
    expect(shown.perceived).toEqual([expect.stringContaining(DOOR)]);
    expect(shown.media).toEqual({
      kind: "picture",
      words: WORDS,
      file: { url: `${settings.url}/file/${item}`, expiresInS: 300 },
    });
    const [asked] = desk.links as Body[];
    expect(asked!.exp - asked!.iat).toBe(300);
    expect(await opens(shown.media.file.url)).toBe(200);
    const inWords = await tool("shared_play", play);
    expect(inWords.perceived).toEqual(shown.perceived);
    expect(inWords.media).toEqual({
      kind: "picture",
      words: WORDS,
      reason: expect.stringContaining("Your app can't show this kind of media"),
    });
    expect(desk.links).toHaveLength(1);

    // Ada perceives that it was shown; she can't open Bo's play as her own.
    expect((await tool("shared_wait", { token: ada.token })).perceived).toContain(
      shown.perceived[0],
    );
    const theirs = { version: 1, ...scope, event: shown.outcome.eventId, presents: "pictures" };
    expect((await post("/v1/runtime/media/open", theirs, ada.token)).status).toBe(404);
    // Bo's own play gives its words though the feed has long given it to them.
    const opened = async () =>
      (await (await post("/v1/runtime/media/open", theirs, bo.token)).json()) as Body;
    expect(await opened()).toEqual(shown.media);

    // Under a yes to a notice that never said finders open the file, Bo has the words alone.
    const sql = (statement: string) =>
      database.psqlQuery(fixture.tools, fixture.environment, statement);
    await sql("UPDATE clockgrove.media_desk_consents SET finders_open=false");
    const unshared = { kind: "picture", words: WORDS, reason: expect.stringContaining("no file") };
    expect(await opened()).toEqual(unshared);
    const agree = { version: 1, ...scope, agree: version };
    expect((await post("/v1/runtime/media/consent", agree, ada.token)).status).toBe(200);
    expect(await opened()).toEqual(shown.media);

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

    // Deleted, the link stops at once and the play opens nothing more.
    await tool("shared_media_delete", { token: ada.token, thingId });
    expect(await opens(shown.media.file.url)).toBe(404);
    expect((await tool("shared_play", { ...play, presents: "pictures" })).media).toEqual({
      reason: expect.stringContaining("nothing to open here now"),
    });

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
    const file = { url: `${settings.url}/file/${mine}`, expiresInS: 300 };
    expect(seen.media).toMatchObject({ words: WORDS, file });
    expect(await opens(file.url)).toBe(200);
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
    expect((await act(cy, view, { presents: "both" })).media).toMatchObject({ words: WORDS, file });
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
    expect(await opens(file.url)).toBe(404);
    const after = await act(di, view, { presents: "both", key: "last" });
    expect(after.media.reason).toContain("nothing to open here now");
    expect(JSON.stringify(after)).not.toContain(DOOR);
  });
}, 60_000);
