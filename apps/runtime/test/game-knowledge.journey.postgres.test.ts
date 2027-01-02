// test-tier: 1
// test-seconds: 20
// test-claim: Only players of an opted-in ended game can trace character knowledge, without visitor words.
// test-reason: Real MCP sessions, character turns, journal replay and PostgreSQL visibility must agree.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import {
  decodeBrowserScope,
  hearingWindow,
  reviewRequest,
  visitorRequest,
  WorldClient,
} from "../../../packages/client/src/index.js";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { localWorldSource } from "../local/world-pack.js";
import { guestScope, guestWorlds, poster } from "./guest-shared-world.js";
import { playerRequest } from "./player-request.js";
import { recordedFactory } from "./recorded-factory.js";
import { wickerfold } from "./wickerfold-world.js";

const hidden = "The seed came from Marlow.";
const lie = "I picked it myself.";
const personId = "wick.bettany";
const stances = {
  schemaVersion: 1,
  subjects: [
    {
      id: "seed",
      asked: ["the seed"],
      facts: [
        {
          id: "origin",
          claims: [
            { id: "gift", says: hidden, heard: ["a gift"], true: true },
            { id: "picked", says: "She picked it.", heard: ["she picked it"] },
          ],
        },
      ],
    },
  ],
  characters: [
    { actorId: "wick.ansel", believes: ["picked"], subjects: [] },
    {
      actorId: personId,
      believes: ["gift"],
      subjects: [
        {
          subject: "seed",
          stance: "lie",
          claim: "picked",
          line: { says: lie, claims: ["picked"] },
          tell: { says: "It was a gift.", claims: ["gift"] },
          closed: { says: "Enough.", claims: [] },
          ends: { heard: "any" },
        },
      ],
    },
  ],
};
const game = {
  id: "seed",
  name: "Seed",
  about: "Find its origin.",
  players: { min: 2, max: 2 },
  start: { on: "players" },
  endings: [
    {
      id: "late",
      name: "Late",
      how: "It gets late.",
      says: "It is late.",
      when: { is: "elapsed", ms: 3600000000 },
      result: "neither",
    },
  ],
};

it("keeps the account shut through play and opens it only to the players on surrender", async ({
  onTestFinished,
}) => {
  const pack = await mkdtemp(join(tmpdir(), "knowledge-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  await cp(wickerfold, pack, { recursive: true });
  const manifest = join(pack, "manifest.json");
  const source = JSON.parse(await readFile(manifest, "utf8"));
  for (const [name, edit] of [
    ["behavior", { stances }],
    [
      "visitors",
      {
        notebook: true,
        allowedMedia: ["picture", "ambient_sound"],
        guestMedia: ["picture", "ambient_sound"],
        games: [{ ...game, revealKnowledge: true }],
      },
    ],
  ] as const) {
    const file = `policies/${name}.json`;
    const path = join(pack, "resources", file);
    const resource = decodeResource(await readFile(path), file) as any;
    Object.assign(name === "behavior" ? resource.policy : resource, edit);
    const bytes = encodeResource(resource);
    await writeFile(path, bytes);
    source.policies.find((p: { path: string }) => p.path === file).sha256 = await sha256Hex(bytes);
  }
  await writeFile(manifest, encodeResource(source));
  await writeFile(manifest, encodeResource((await localWorldSource(pack, "knowledge")).manifest));
  const start = await guestWorlds(onTestFinished);
  const { factory, inputs, results } = recordedFactory();
  factory.mediaFactory.paid.allowanceMicrousd = factory.mediaFactory.paid.limitMicrousd;
  const { world, client } = await start("village", true, pack, { ...factory, holdMediaTime: true });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${world.origin}/mcp`)));
  onTestFinished(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool(playerRequest(name, args));
    const content = result.content as { text: string }[];
    return { result, content, value: JSON.parse(content[0]!.text) };
  };
  async function play(name: string, args: Record<string, unknown> = {}) {
    const answer = await call(name, args);
    expect(JSON.stringify(answer)).not.toContain(hidden);
    expect(JSON.stringify(answer)).not.toContain('"knowledge"');
    return answer.value;
  }
  const a = await play("play_join");
  expect(
    (await play("talk", { token: a.token, personId, text: "The seed?" })).outcome.reply.text,
  ).toBe(lie);
  const b = await play("play_join");
  const c = await play("play_join");
  const gameId = "game-1";
  const act = async (token: string, kind: string, extra: object = {}) => {
    const result = await play("action", { token, kind, ...extra });
    expect(result.outcome.status).toBe("committed");
  };
  await act(a.token, "game-start", { game: "seed" });
  await act(a.token, "game-invite", { gameId, personaId: b.personaId });
  await act(b.token, "game-join", { gameId });
  const scope = await guestScope(world.origin, a.token);
  const post = poster(world.origin);
  const sdk = new WorldClient(world.origin);
  const review = (
    token: string,
    from: number,
    until: number,
    presents: "text" | "sound" = "sound",
  ) =>
    sdk.readTurnMedia(
      async () => token,
      decodeBrowserScope(scope),
      { turnMedia: "review", gameId, actor: personId, from, until, presents },
      new AbortController().signal,
    );
  expect((await review(a.token, 0, 5000)).content).toEqual([]);
  const context = await (
    await post("/v1/runtime/visitors/state", { remember: false, version: 1, ...scope }, a.token)
  ).json();
  const { body } = visitorRequest(scope as never, (context as { command: unknown }).command, {
    kind: "sound",
    action: { kind: "clap" },
  });
  expect((await post("/v1/runtime/commands", body, a.token)).status).toBe(200);
  const whisperText = "Keep this between us.";
  const whisper = await play("whisper", {
    token: b.token,
    personId: c.personaId,
    text: whisperText,
  });
  expect(whisper.outcome.text).toContain(whisperText);
  const privateWords = "About the seed, old friend?";
  expect(
    (await play("talk", { token: b.token, personId, text: privateWords })).outcome.reply.text,
  ).toBe(lie);
  for (const { token } of [a, b, c]) {
    for (const name of ["scene", "wait", "play_games", "play_notebook", "play_media", "plot"])
      await play(name, { token });
    await play("provenance", { token, target: "absent" });
    await play("play_why", { token, eventIds: ["absent"] });
    await play("action", { token, kind: "game-join", gameId: "absent" });
  }
  await act(a.token, "game-give-up", { gameId });
  await play("play_games", { token: c.token });
  // The outsider's own notebook cannot stand in for a game they never played.
  const foreign = await sdk.readTurnMedia(
    async () => c.token,
    decodeBrowserScope(scope),
    { turnMedia: "board", gameId, presents: "pictures" },
    new AbortController().signal,
  );
  expect(foreign.content).toEqual([]);
  expect(inputs).toHaveLength(0);
  for (const { token } of [a, b]) {
    const answer = await call("play_games", { token });
    expect(answer.result.isError).not.toBe(true);
    expect(answer.result.structuredContent).toEqual(answer.value);
    expect(JSON.stringify(answer)).not.toContain(whisperText);
    expect(JSON.stringify(answer)).not.toContain(privateWords);
    const { knowledge } = answer.value.ended[0];
    expect(answer.content[1]?.text).toBe(knowledge.words);
    const played = await call("play_games", { token });
    expect(played.value.ended[0].knowledge).toEqual(knowledge);
    expect(played.content[1]?.text).toBe(knowledge.words);
    expect(knowledge.words).toContain(hidden);
    expect(knowledge.words).toContain(lie);
    const actors = knowledge.characters;
    expect(actors.find((one: { actor: string }) => one.actor === personId).sounds).toContainEqual({
      effect: "clapping",
      lengthMs: 5000,
      distance: 0,
      at: expect.any(Number),
    });
    expect(
      actors.find((one: { actor: string }) => one.actor === "wick.ansel").facts,
    ).toContainEqual(expect.objectContaining({ words: "She picked it.", truth: false }));
    expect(
      knowledge.moments.filter((m: { event: string }) => m.event === "social.answered"),
    ).toHaveLength(token === b.token ? 1 : 0);
    if (token === a.token) {
      const character = actors.find((one: { actor: string }) => one.actor === personId);
      const at = character.sounds.find((one: { effect: string }) => one.effect === "clapping").at;
      expect(reviewRequest(gameId, character, at, at)).toBeNull();
      expect(reviewRequest(gameId, character, at + 5000, at + 5001)).toBeNull();
      expect(hearingWindow(character, at + 500, at + 1500)?.transcript).toContainEqual({
        start: 0,
        end: 1,
        name: "wick.bettany’s memory of clapping.",
      });
      expect((await review(c.token, at, at + 5000)).content).toEqual([]);
      expect((await review(token, at + 5000, at + 5001)).content).toEqual([]);
      expect((await review(token, at + 500, at + 1500, "text")).content[0]).toEqual({
        type: "text",
        text: "Clip transcript: wick.bettany’s memory of clapping.",
      });
      expect(inputs).toHaveLength(0);
      const board = await sdk.readTurnMedia(
        async () => token,
        decodeBrowserScope(scope),
        { turnMedia: "board", gameId },
        new AbortController().signal,
      );
      expect(board.content[1]?.type, JSON.stringify(board.content[0])).toBe("image");
      expect(inputs[0]?.revealed).toBe(knowledge.words);
      let clip = await review(token, at + 500, at + 1500);
      if (JSON.stringify(clip.content).includes("took too long")) {
        await expect
          .poll(async () => {
            clip = await review(token, at + 500, at + 1500);
            return JSON.stringify(clip.content);
          })
          .not.toContain("still making");
      }
      expect(
        inputs[1]?.memory,
        JSON.stringify(clip.content[1]?.type === "text" ? clip.content : []),
      ).toEqual({
        witness: personId,
        lengthMs: 1000,
        sounds: [{ effect: "clapping", distance: 0, at: 0, lengthMs: 1000 }],
      });
      expect(clip.content[1]?.type, JSON.stringify([clip.content[0], results[1]])).toBe("audio");
      const window = { gameId, personId, from: at + 500, until: at + 1500 };
      const heard = await call("play_hear", { token, ...window, presents: "sound" });
      expect(heard.content.slice(1)).toEqual(clip.content);
      const outsider = await call("play_hear", { token: c.token, ...window });
      expect(outsider.value.reason).toContain("released no such sound");
      expect((await review(token, at + 500, at + 1500)).content).toEqual(clip.content);
      expect((await review(token, at, at + 2000)).content).toEqual([
        { type: "text", text: "Clip transcript: wick.bettany’s memory of clapping." },
        {
          type: "text",
          _meta: { reason: "depleted" },
          text: expect.stringContaining("none left for now"),
        },
      ]);
      expect(inputs).toHaveLength(2);
      const asked = { token, board: true, presents: "pictures" };
      const plain = await call("play_notebook", asked);
      expect(plain.content[2]).toMatchObject({ type: "image" });
      expect(plain.content[1]?.text).not.toContain(hidden);
      const page = await call("play_notebook", { ...asked, gameId });
      expect(page.content[1]?.text).toContain(hidden);
      expect(
        (await call("play_notebook", { ...asked, token: c.token, gameId })).result.isError,
      ).toBe(true);
    }
    const facts = actors.find((one: { actor: string }) => one.actor === personId).facts;
    const reply = facts.find((f: { said?: string }) => f.said === lie);
    expect(reply).toMatchObject({ source: "lie", words: hidden, truth: true });
    expect(facts.find((f: { id: string }) => f.id === reply.causes[0])).toMatchObject({
      words: hidden,
      source: "starting belief",
      truth: true,
    });
  }
});
