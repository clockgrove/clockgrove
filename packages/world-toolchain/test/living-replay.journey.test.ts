// test-tier: 1 (30s)
// test-reason: Starts an installed package
// test-seconds: 16
// test-claim: Living replay checks a no-change ruling and reports the step and both sides of drift.
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it, onTestFinished } from "vitest";
import { writePrivateLighthouse } from "../../simulator/test/fixtures/private-lighthouse.js";
import { installRuntime } from "./installed-runtime.js";

it("checks a free act, its ruling, operands, observer and intermediate score on replay", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "living-replay-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const options = await installRuntime(cwd);
  await writePrivateLighthouse(join(cwd, "tower"), "gallery");
  const postgres = execFileSync("pg_config", ["--bindir"], options).trim();
  const run = (...args: string[]) =>
    promisify(execFile)(
      process.execPath,
      ["node_modules/.bin/clockgrove", "world", "playtest", ...args],
      {
        ...options,
        env: {
          ...options.env,
          PATH: `${postgres}:${process.env.PATH}`,
          XDG_STATE_HOME: cwd,
          VERCEL_AI_GATEWAY_API_KEY: "",
        },
      },
    );
  const words = "Turn the desk to gold with the hammer.";
  const input = { words, toolId: "beacon.hammer", targetId: "beacon.desk" };
  const look = {
    place: { name: "Lighthouse hall" },
    things: [
      { id: input.toolId, name: "Hammer" },
      { id: input.targetId, name: "Desk" },
    ],
  };
  const gameScore = { id: "instance", game: "climb", score: 0 };
  const calls = [
    { name: "play_start", answer: { look } },
    {
      name: "play_act",
      input,
      answer: { look, gameScore, outcome: { status: "committed", ruling: { changed: false } } },
    },
    {
      name: "play_act",
      input: { action: { kind: "go", exit: "north" } },
      answer: {
        look: { place: { name: "Chart gallery" } },
        gameScore: { ...gameScore, score: 1, result: "win" },
        outcome: { status: "committed" },
      },
    },
  ];
  await writeFile(join(cwd, "win.json"), JSON.stringify({ won: true, calls }));
  await run("save", "--pack", "tower", "--record", "win.json", "--wording", "1=" + words);
  const folder = join(cwd, "tower/playtest-goldens");
  const { steps } = JSON.parse(await readFile(join(folder, "win.json"), "utf8"));
  expect(steps[0]).toMatchObject({
    action: { kind: "words", text: words, toolId: { name: "Hammer" }, targetId: { name: "Desk" } },
    changed: false,
  });
  await writeFile(join(cwd, "answers.json"), JSON.stringify({ [words]: { kind: "none" } }));
  const world = spawn(
    process.execPath,
    [
      "node_modules/.bin/clockgrove",
      "world",
      "dev",
      "--pack",
      "tower",
      "--ephemeral",
      "--port",
      "0",
      "--referee-script",
      "answers.json",
      "--record",
      "hand.json",
    ],
    {
      cwd,
      // An unread pipe would fill with the world's log and stop it.
      stdio: ["ignore", "pipe", "ignore"],
      env: {
        ...options.env,
        PATH: postgres + ":" + process.env.PATH,
        XDG_STATE_HOME: cwd,
        VERCEL_AI_GATEWAY_API_KEY: "",
      },
    },
  );
  const closed = once(world, "close");
  const client = new Client({ name: "replay", version: "1.0.0" });
  try {
    const lines = createInterface({ input: world.stdout });
    const { value } = await lines[Symbol.asyncIterator]().next();
    if (!value) throw new Error("World exited before ready");
    await client.connect(new StreamableHTTPClientTransport(new URL(JSON.parse(value).mcpUrl)));
    const { play } = await import(new URL("../src/golden.mjs", import.meta.url).href);
    const first = steps[0];
    const drift = async (change: object, difference: string) => {
      const result = await play(client, [{ ...first, ...change }]);
      expect(result.failure).toEqual({ index: 1, kind: "words", difference });
    };
    await drift(
      { action: { ...first.action, toolId: { name: "Anvil" } } },
      'expected one match for "Anvil", got 0',
    );
    await drift(
      { action: { ...first.action, targetId: { player: 2 } } },
      "expected player 2, got no player",
    );
    await drift({ game: "absent" }, "expected one matching game absent, got 0");
    await drift({ state: { ...first.state, score: 2 } }, "score expected 2, got 0");
    await drift({ changed: true }, "ruling.changed expected true, got false");
    const result = await play(client, steps);
    expect(result.failure).toBeUndefined();
    expect(result.matched).toEqual([true, true]);

    // The same win, made by hand in this world, is kept from the author's own record of it.
    const hand = await readFile(join(cwd, "hand.json"), "utf8");
    expect(JSON.parse(hand)).toMatchObject({ pack: { id: expect.any(String) }, won: true });
    expect(hand).not.toMatch(/"(token|invitation)": "(?!hidden")/u);
    await run("save", "--pack", "tower", "--record", "hand.json", "--wording", "1=" + words);
    const kept = JSON.parse(await readFile(join(folder, "hand.json"), "utf8"));
    expect(kept.steps).toMatchObject([{ changed: false }, { action: { kind: "move" } }]);
    expect((await play(client, kept.steps)).failure).toBeUndefined();

    // Drop only the receipt from a real act to exercise an incomplete answer.
    const damaged = await play(
      {
        async callTool(request: Parameters<Client["callTool"]>[0]) {
          const reply = await client.callTool(request);
          if (request.name === "play_act") {
            const block = reply.content[0];
            if (block?.type === "text") {
              const answer = JSON.parse(block.text);
              delete answer.outcome;
              return { ...reply, content: [{ type: "text", text: JSON.stringify(answer) }] };
            }
          }
          return reply;
        },
      },
      steps,
    );
    expect(damaged.failure).toEqual({
      index: 1,
      kind: "words",
      difference: "outcome expected playing, got no outcome",
    });
  } finally {
    await client.close();
    world.kill("SIGTERM");
    await closed;
  }
});
