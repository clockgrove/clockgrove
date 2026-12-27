// test-tier: 0
// test-seconds: 3
// test-claim: Over HTTP a guest pours and holds a light in an ordinary game, cave and expedition.
//   The client reads fire cues, history and refusals, and each visitor gets their own recap.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { type PrivateGameAction, PrivateGameClient } from "../../../packages/client/src/index.js";
import { elementSource } from "../../../packages/simulator/test/fixtures/elements-game.js";
import {
  bucket,
  caveSource,
  expeditionSource,
  type Fact,
  jug,
  lantern,
  rag,
} from "../../../packages/simulator/test/fixtures/played-elements.js";
import { editVisitorPolicy } from "../../../packages/simulator/test/fixtures/winnability.js";
import { openPrivateGames } from "../local/private-games.js";
import { privateGameDefinition } from "../local/world-pack.js";

const ORIGIN = "https://games.example";

type Source = Awaited<ReturnType<typeof elementSource>>;

async function serve(source: Source, onTestFinished: (done: () => Promise<void>) => void) {
  const { definition } = (await privateGameDefinition(source as never))!;
  const directory = await mkdtemp(join(tmpdir(), "guest-elements-"));
  const { tenantId, worldId, timelineId } = definition.state;
  const games = openPrivateGames({
    scope: { tenantId, worldId, timelineId },
    spaces: definition.policy.spaceDefinitions.map(({ id }) => id),
    definition,
    worldId,
    telemetry: {} as never,
    issuers: [],
    keys: {},
    directory,
    now: Date.now,
  });
  const { fetch } = games.bind(async () => undefined);
  onTestFinished(async () => {
    await games.close();
    await rm(directory, { recursive: true, force: true });
  });
  const client = new PrivateGameClient(ORIGIN, (input, init) =>
    fetch(new Request(input as URL, init)),
  );
  const { answer, token } = await client.start();
  const { gameId } = answer;
  const act = (action: PrivateGameAction) => client.act(gameId, token!, action);
  return { client, fetch, act, gameId, token: token! };
}

const told = (seen: { facts?: readonly { subject: string; words: string }[] }, subject: string) =>
  (seen.facts ?? []).filter((fact) => fact.subject === subject).map(({ words }) => words);

it("pours and holds over HTTP, and the client reads what the fire did", async ({
  onTestFinished,
}) => {
  const source = await elementSource(
    [
      ["glass", "capacity", 4],
      ["glass", "holds", "water"],
      ["glass", "amount", 3],
      ["cistern", "capacity", 2],
      ["axe-01", "material", "straw"],
      ["hammer", "material", "brass"],
    ],
    { fire: true },
  );
  const { client, act, gameId, token } = await serve(source, onTestFinished);
  const [jug, bucket, lantern, rag] = ["glass", "cistern", "hammer", "axe-01"].map(
    (name) => `beacon.${name}`,
  ) as [string, string, string, string];

  await act({ kind: "pickup", objectId: jug });
  const poured = await act({ kind: "pour", objectId: jug, into: bucket });
  expect(told(poured, bucket)).toContain("It holds 2 measures of water.");
  expect(told(poured, jug)).toContain("It is empty.");
  const dry = await client.act(gameId, token, { kind: "pour", objectId: jug });
  expect(dry.refusal).toEqual({ code: "empty", reason: "The Jug is empty." });

  await act({ kind: "pickup", objectId: lantern });
  await act({ kind: "light", target: lantern });
  const held = await act({ kind: "hold", objectId: lantern, targetId: rag });
  expect(told(held, rag)).toContain("It is burning.");
  await act({ kind: "wait" });
  const { perceptions } = await client.perceptions(gameId, token, { after: 0 });
  expect(perceptions.map(({ perception }) => perception)).toEqual([
    { kind: "fire", sense: "sight", text: "A fire burns here." },
    { kind: "fire", sense: "smell", text: "You smell smoke." },
    { kind: "fire", sense: "hearing", text: "You hear a fire crackle." },
  ]);
  expect((await client.thingHistory(gameId, token, rag)).changes).toMatchObject([
    { thing: rag, act: "wait", how: "fire", from: "whole", to: "ash" },
  ]);
});

it("plays the same acts in a cave and an expedition", async ({ onTestFinished }) => {
  const facts: Fact[] = [
    ["rag", "material", "linen"],
    ["jug", "capacity", 4],
    ["jug", "holds", "water"],
    ["jug", "amount", 3],
    ["bucket", "capacity", 2],
  ];
  const fires = [
    { kind: "fire", sense: "sight", text: "A fire burns here." },
    { kind: "fire", sense: "smell", text: "You smell smoke." },
    { kind: "fire", sense: "hearing", text: "You hear a fire crackle." },
  ];
  for (const source of [
    await caveSource(facts, { fire: true }),
    await expeditionSource(facts, { fire: true }),
  ]) {
    const { client, act, gameId, token } = await serve(source, onTestFinished);
    const take = await act({ kind: "pickup", objectId: lantern });
    expect(told(take, jug)).toContain("It holds 3 measures of water.");
    await act({ kind: "light", target: lantern });
    const held = await act({ kind: "hold", objectId: lantern, targetId: rag });
    expect(told(held, rag)).toContain("It is burning.");
    const { perceptions } = await client.perceptions(gameId, token, { after: 0 });
    expect(
      perceptions.map(({ perception }) => perception).filter(({ kind }) => kind === "fire"),
    ).toEqual(fires);
    // Only the cave lets a visitor carry the jug.
    const refused = await client.act(gameId, token, { kind: "pour", objectId: jug, into: bucket });
    expect(refused.refusal).toEqual({
      code: "not-carried",
      reason: "You are not carrying the jug.",
    });
  }
});

it("recaps a game that began with a fire burning, for one visitor and for two", async ({
  onTestFinished,
}) => {
  const facts: Fact[] = [
    ["stool", "material", "pine"],
    ["stool", "heat", "burning"],
  ];
  const cave = await caveSource(facts, { fire: true, visitors: 2 });
  const ordinary = await editVisitorPolicy(cave, ({ game: _cave, ...policy }) => ({
    ...policy,
    game: { fire: true, visitors: { maximum: 2 } },
  }));
  for (const source of [cave, ordinary]) {
    const { client, fetch, act, gameId, token } = await serve(source, onTestFinished);
    const { perceptions } = await client.perceptions(gameId, token, { after: 0 });
    expect(perceptions.map(({ cause, perception }) => [cause, perception.kind])).toEqual([
      [1, "fire"],
      [1, "fire"],
      [1, "fire"],
    ]);
    await act({ kind: "wait" });
    // Each visitor's recap: what they did, by turn, and how many of the fire's cues reached them.
    const recap = async (visitor: string) => {
      const response = await fetch(
        new Request(`${ORIGIN}/v1/private-games/${gameId}/recap?guest=1`, {
          headers: { authorization: `Bearer ${visitor}` },
        }),
      );
      expect(response.status).toBe(200);
      const { answers } = JSON.parse(await response.text());
      const kinds = answers.map((entry: { kind: string; turn?: number }) =>
        entry.kind === "action" ? `turn ${entry.turn}` : entry.kind,
      );
      return kinds.filter((kind: string) => kind === "perception" || kind.startsWith("turn"));
    };
    const cues = ["perception", "perception", "perception"];
    expect(await recap(token)).toEqual([...cues, "turn 1"]);
    const { invitation } = await client.invite(gameId, token);
    const { token: bob } = await client.join(invitation);
    // The starter also saw Bob arrive.
    expect(await recap(token)).toEqual([...cues, "turn 1", "perception"]);
    expect(await recap(bob!)).toEqual(cues);
  }
});
