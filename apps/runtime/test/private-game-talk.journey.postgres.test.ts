// test-tier: 0
// test-seconds: 12
// test-claim: Over /mcp a private game's character answers from what it perceived and remembers it
//   across a restart, never sends a fact only the player saw, and answers the pack's line with
//   models off, a failed call or a spent cap; each answer is journaled and scores nothing.

import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { encodeResource } from "@clockgrove/world-pack-sdk";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { lighthouseSource } from "../../../packages/simulator/test/fixtures/winnability.js";
import { characterTalkMessages } from "../src/character-talk.js";
import { call, serve } from "./private-game-http.js";
import { recordedResponse } from "./referee-scenarios.js";

const PLANTED = "PLANTED-FACT-7Q";
const pilot = {
  id: "beacon.pilot",
  placeId: "beacon.gallery",
  persona: "The harbour pilot, who watches the gallery.",
  speech: "Short and gruff.",
  knew: ["The lamp above has been dark for a week."],
  unavailable: "The Pilot only grunts.",
};

async function writePack(path: string) {
  const { manifest, resources } = await lighthouseSource((policy) => ({
    ...policy,
    entities: policy.entities.map((entity) =>
      entity.id === "beacon.axe-01"
        ? { ...entity, description: `A sharp axe. ${PLANTED}` }
        : entity,
    ),
    game: {
      points: [{ id: "lens", when: { kind: "moved", spaceId: "beacon.tower" } }],
      win: { points: ["lens"] },
      characters: [pilot],
    },
  }));
  for (const [name, bytes] of Object.entries(resources)) {
    const file = join(path, "resources", name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  await writeFile(join(path, "manifest.json"), encodeResource(manifest));
}

async function guest(origin: string) {
  const client = new Client(
    { name: "guest", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`)));
  const tool = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const { text } = (result.content as { text: string }[])[0]!;
    expect(result.isError, text).not.toBe(true);
    return JSON.parse(text);
  };
  return { client, tool };
}

const spoken = (answer: { speech?: { text: string }[] }) => answer.speech?.map(({ text }) => text);

it("a character answers over /mcp from what it perceived and remembers it across a restart, and the pack's line with models off", async ({
  onTestFinished,
}) => {
  const pack = await mkdtemp(join(tmpdir(), "private-talk-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  await writePack(pack);
  const grunt = "The Pilot only grunts.";
  const ask = (topic: string) => ({ kind: "talk", characterId: "beacon.pilot", topic });

  // Models off: the player plays and the character answers the pack's line.
  const game = await serve(
    pack,
    async ({ origin }) => {
      const { client, tool } = await guest(origin);
      try {
        const { gameId, token } = await tool("start_game", {});
        const act = (action: object) => tool("act", { gameId, token, action });
        await act({ kind: "pickup", objectId: "beacon.axe-01" });
        await act({ kind: "pickup", objectId: "beacon.hammer" });
        await act({ kind: "move", exit: "north" });
        await act({ kind: "drop", objectId: "beacon.hammer" });
        expect(spoken(await act(ask("What did I put down?")))).toEqual([grunt]);
        expect(spoken(await act(ask("Where is the axe?")))).toEqual([grunt]);
        return { gameId, token };
      } finally {
        await client.close();
      }
    },
    Date.now,
    undefined,
    "",
  );

  // A loopback gateway answers from the request: from memory when it holds the hammer, not
  // knowing when it holds no axe, empty when asked about a storm.
  const bodies: string[] = [];
  // Asked whether the hammer is still there, the stand-in first undoes the player's last turn.
  let undo = async () => {};
  const gateway = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    bodies.push(body);
    const question = body.split("The visitor asks you:").at(-1) ?? "";
    if (question.includes("still there")) await undo();
    const reply = question.includes("storm")
      ? ""
      : question.includes("axe")
        ? body.includes("Axe")
          ? "The axe is in the hall."
          : "I never saw an axe."
        : body.includes("put down the Hammer")
          ? "You put the hammer down, there."
          : "I saw nothing.";
    const answer = recordedResponse(reply);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(await answer.text());
  });
  onTestFinished(() => void gateway.close());
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const address = gateway.address();
  if (!address || typeof address === "string") throw new Error("missing gateway port");

  // After a restart, with models on, the same game remembers what the player said and did.
  await serve(
    pack,
    async ({ origin }) => {
      const { client, tool } = await guest(origin);
      try {
        const act = (action: object) => tool("act", { ...game, action });
        expect(spoken(await act(ask("What did I put down?")))).toEqual([
          "You put the hammer down, there.",
        ]);
        const remembered = bodies[0]!;
        for (const line of [
          "I saw the visitor come in.",
          "I saw the visitor put down the Hammer.",
          "What did I put down?",
          "Where is the axe?",
          grunt,
          "The lamp above has been dark for a week.",
        ])
          expect(remembered).toContain(line);
        // Never perceived: the axe was taken where the character could not see it.
        expect(spoken(await act(ask("Where is the axe?")))).toEqual(["I never saw an axe."]);
        expect(bodies.join("")).not.toContain(PLANTED);
        expect(bodies.join("")).not.toContain("take the Axe");
        // An undo while the model answers: the reply drew on a turn no longer played, so the
        // act is refused and nothing is stored.
        undo = () => call(origin, `/${game.gameId}/undo`, game.token, {});
        const raced = await client.callTool({
          name: "act",
          arguments: { ...game, action: ask("Is the hammer still there?") },
        });
        expect(raced.isError).toBe(true);
        expect(JSON.stringify(raced.content)).toContain("game-changed");
        undo = async () => {};
        // A failed answer and a spent cap answer the pack's line, and play goes on.
        expect(spoken(await act(ask("Was there a storm?")))).toEqual([grunt]);
        expect(spoken(await act(ask("What did I put down?")))).toEqual([grunt]);
        expect(bodies).toHaveLength(4);
        const moved = await act({ kind: "pickup", objectId: "beacon.hammer" });
        expect(moved.inventory).toHaveLength(2);

        // The journal keeps each answer, so a resume never asks again.
        const { journal } = await call(origin, `/${game.gameId}/journal`, game.token);
        const replies = journal.flatMap(
          (entry: { kind: string; action?: { kind: string; reply?: object } }) =>
            entry.kind === "action" && entry.action?.kind === "talk" ? [entry.action.reply] : [],
        );
        expect(replies).toEqual([
          { text: grunt, source: "fallback", why: "off" },
          { text: grunt, source: "fallback", why: "off" },
          { text: "You put the hammer down, there.", source: "model" },
          { text: "I never saw an axe.", source: "model" },
          { text: grunt, source: "fallback", why: "failed" },
          { text: grunt, source: "fallback", why: "budget" },
        ]);
        // Nothing a character said scored a point.
        expect(moved.score).toBe(0);
      } finally {
        await client.close();
      }
    },
    Date.now,
    // Loopback tariff (spend.ts): 50 per output token. Each answer reserves 400 tokens (20,000)
    // and settles the 50 the stand-in reports (2,500): a fourth reservation fits, a fifth not.
    { gatewayOrigin: `http://127.0.0.1:${address.port}`, spendCapMicrousd: 28_500 },
  );
}, 240_000);

it("fits a talk to the gateway's input measure at the pack's largest, newest memories kept", () => {
  // Three UTF-8 bytes a character: the pack's longest persona, speech and knew, and the longest
  // question, then 32 memories of the longest quoted words.
  const wide = (length: number) => "語".repeat(length);
  const request = {
    characterId: "beacon.pilot",
    name: wide(80),
    persona: wide(2000),
    speech: wide(500),
    knew: Array.from({ length: 16 }, () => wide(500)),
    memories: Array.from({ length: 32 }, (_, i) => `${i} said: ${wide(1000)}`),
    question: wide(1000),
  };
  const fitted = characterTalkMessages(request);
  expect(fitted).toBeDefined();
  const sent = fitted!.messages[0]!.text;
  expect(sent).toContain(request.question);
  expect(sent).toContain("31 said:");
  expect(sent).not.toContain("- 0 said:");
  expect(characterTalkMessages({ ...request, memories: [] })).toBeDefined();
});
