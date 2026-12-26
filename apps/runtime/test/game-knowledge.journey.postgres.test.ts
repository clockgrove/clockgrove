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
import { visitorRequest } from "../../../packages/client/src/index.js";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { localWorldSource } from "../local/world-pack.js";
import { guestScope, guestWorlds, poster } from "./guest-shared-world.js";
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
    ["visitors", { games: [{ ...game, revealKnowledge: true }] }],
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
  const { world, client } = await start("village", true, pack);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${world.origin}/mcp`)));
  onTestFinished(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as { text: string }[];
    return { result, content, value: JSON.parse(content[0]!.text) };
  };
  async function play(name: string, args: Record<string, unknown> = {}) {
    const answer = await call(name, args);
    expect(JSON.stringify(answer)).not.toContain(hidden);
    expect(JSON.stringify(answer)).not.toContain('"knowledge"');
    return answer.value;
  }
  const a = await play("shared_join");
  expect(
    (await play("shared_talk", { token: a.token, personId, text: "The seed?" })).outcome.reply.text,
  ).toBe(lie);
  const b = await play("shared_join");
  const c = await play("shared_join");
  const gameId = "game-1";
  const act = async (token: string, kind: string, extra: object = {}) => {
    const result = await play("shared_commons", { token, kind, ...extra });
    expect(result.outcome.status).toBe("committed");
  };
  await act(a.token, "game-start", { game: "seed" });
  await act(a.token, "game-invite", { gameId, personaId: b.personaId });
  await act(b.token, "game-join", { gameId });
  const scope = await guestScope(world.origin, a.token);
  const post = poster(world.origin);
  const context = await (
    await post("/v1/runtime/visitors/context", { version: 1, ...scope }, a.token)
  ).json();
  const { body } = visitorRequest(scope as never, context as never, {
    kind: "sound",
    action: { kind: "clap" },
  });
  expect((await post("/v1/runtime/commands", body, a.token)).status).toBe(200);
  const whisperText = "Keep this between us.";
  const whisper = await play("shared_whisper", {
    token: b.token,
    personId: c.personaId,
    text: whisperText,
  });
  expect(whisper.outcome.text).toContain(whisperText);
  const privateWords = "About the seed, old friend?";
  expect(
    (await play("shared_talk", { token: b.token, personId, text: privateWords })).outcome.reply
      .text,
  ).toBe(lie);
  for (const { token } of [a, b, c]) {
    for (const name of [
      "shared_look",
      "shared_wait",
      "shared_games",
      "shared_notebook",
      "shared_media",
      "shared_plot",
    ])
      await play(name, { token });
    await play("shared_who_left", { token, target: "absent" });
    await play("shared_open", { token, eventIds: ["absent"] });
    await play("shared_commons", { token, kind: "game-join", gameId: "absent" });
  }
  await act(a.token, "game-give-up", { gameId });
  await play("shared_games", { token: c.token });
  for (const { token } of [a, b]) {
    const answer = await call("shared_games", { token });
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
