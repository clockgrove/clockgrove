import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { writeLighthouseGame } from "../../../packages/simulator/test/fixtures/winnability.js";
import {
  bundleLocalWorker,
  type LocalWorldOptions,
  type LocalWorldReady,
  runLocalWorld,
} from "../local/world.js";

const run = promisify(execFile);
const scratch = "Pry at the desk drawer with the hammer claw, scratching the wood.";
const gold = "Turn the desk to gold.";
const pair = { toolId: "beacon.hammer", targetId: "beacon.desk" };
const disclosure = { voiceMode: "interpreted", text: "AI referee decision" };

const live = `
import { PrivateGameClient, decodeRefereeRuling } from "@clockgrove/client";
const client = new PrivateGameClient(process.argv[2]);
const pair = ${JSON.stringify(pair)};
const { answer, token } = await client.start();
const game = [answer.gameId, token];
// One action ID sent twice: the retry must not reach the gateway again.
const actionId = crypto.randomUUID();
const once = new PrivateGameClient(process.argv[2], (url, init) => {
  const target = new URL(url);
  target.searchParams.set("actionId", actionId);
  return fetch(target, init);
});
const golden = { kind: "referee", action: ${JSON.stringify(gold)}, ...pair };
const implausible = await once.act(...game, golden);
const retried = await once.act(...game, golden).then(
  () => "accepted",
  (refusal) => ({ status: refusal.status, reason: refusal.reason }),
);
const marked = await client.act(...game, { kind: "referee", action: ${JSON.stringify(scratch)}, ...pair });
const spent = await client.act(...game, { kind: "referee", action: ${JSON.stringify(scratch)}, ...pair });
const { journal } = await client.journal(...game);
const position = journal.findLastIndex(entry => entry.action?.kind === "referee") + 1;
const why = await client.whyEvent(...game, position);
console.log(JSON.stringify({
  gameId: answer.gameId, guestId: answer.guestId, token, answer, implausible, retried, marked, spent,
  decoded: decodeRefereeRuling(marked.ruling), position, why
}));
`;
const words = `
import { PrivateGameClient } from "@clockgrove/client";
const client = new PrivateGameClient(process.argv[2]);
const { answer, token } = await client.start();
const game = [answer.gameId, token];
const marked = await client.act(...game, { kind: "referee", action: ${JSON.stringify(scratch)} });
const refused = await client.act(...game, { kind: "referee", action: ${JSON.stringify(gold)} });
const { journal } = await client.journal(...game);
console.log(JSON.stringify({ marked, refused, journal }));
`;
const replay = `
import { PrivateGameClient } from "@clockgrove/client";
const client = new PrivateGameClient(process.argv[2]);
const game = [process.argv[3], process.argv[4]];
const current = await client.current(...game);
const { journal } = await client.journal(...game);
const off = await client.act(...game, { kind: "referee", action: ${JSON.stringify(scratch)}, ...${JSON.stringify(pair)} });
const after = await client.current(...game);
console.log(JSON.stringify({ current, journal, off, after }));
`;

it("rules a free-text referee action through the packed client and replays it without a model", async ({
  onTestFinished,
}) => {
  const work = await mkdtemp(join(tmpdir(), "game-referee-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const pack = join(work, "lighthouse");
  await writeLighthouseGame(pack, {}, "cyclic");
  const build = fileURLToPath(
    new URL("../../../packages/client/release/pack.mjs", import.meta.url),
  );
  const [workerScript, { stdout }] = await Promise.all([
    bundleLocalWorker(work),
    run(process.execPath, [build, join(work, "out")]),
  ]);
  const installed = join(work, "node_modules/@clockgrove/client");
  await mkdir(installed, { recursive: true });
  await run("tar", [
    "-xzf",
    stdout.trim().split("\n").at(-1)!,
    "--strip-components=1",
    "-C",
    installed,
  ]);
  await writeFile(join(work, "live.mjs"), live);
  await writeFile(join(work, "words.mjs"), words);
  await writeFile(join(work, "replay.mjs"), replay);

  const prompts: string[] = [];
  const gateway = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    prompts.push(body);
    const request = JSON.parse(body);
    const labels = Object.keys(request.questions.q.criteria);
    const { action, offers } = JSON.parse(request.stateParts[0].text);
    let choice = action === scratch ? "mark_1" : "none";
    if (offers) {
      const index = offers.findIndex(
        (offer: { grade?: number; toolId?: string; targetId?: string }) =>
          offer.grade === 1 && offer.toolId === pair.toolId && offer.targetId === pair.targetId,
      );
      choice = action === scratch ? `mark_1_${index}` : "outside_the_menu";
    }
    const probabilities = Object.fromEntries(labels.map((label) => [label, +(label === choice)]));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        answers: { q: { type: "choice", choice, probabilities } },
        usage: { inputTokens: 10, outputTokens: 1 },
      }),
    );
  });
  onTestFinished(() => void gateway.close());
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const address = gateway.address();
  if (!address || typeof address === "string") throw new Error("missing gateway port");

  async function world(
    script: string,
    args: string[],
    gatewayOrigin?: string,
    refereeScript?: LocalWorldOptions["refereeScript"],
  ) {
    const ready = Promise.withResolvers<LocalWorldReady>();
    const stop = Promise.withResolvers<void>();
    const workerScript = process.env.CLOCKGROVE_TEST_LOCAL_WORKER;
    const running = runLocalWorld(
      {
        ...(workerScript && { workerScript }),
        pack,
        workerScript,
        port: 0,
        ...(refereeScript && { refereeScript }),
        privateGameDirectory: join(work, "state"),
        sessionMs: 5 * 60_000,
        // Loopback tariff (spend.ts): 50 per output token, reserve 1,024 after one one-token reply.
        ...(gatewayOrigin ? { gatewayOrigin, spendCapMicrousd: 50 * (1024 + 1) } : {}),
      },
      ready.resolve,
      stop.promise,
      gatewayOrigin ? crypto.randomUUID() : "",
    );
    try {
      const ready_ = await Promise.race([ready.promise, running]);
      if (!ready_) throw new Error("Local world stopped before ready");
      const result = await run(process.execPath, [join(work, script), ready_.origin, ...args], {
        cwd: work,
      });
      return JSON.parse(result.stdout);
    } finally {
      stop.resolve();
      await running;
    }
  }

  const first = await world("live.mjs", [], `http://127.0.0.1:${address.port}`);
  const { look, inventory, score } = first.answer;
  expect(first.answer.turn).toBe(0);
  expect(first.implausible).toMatchObject({ turn: 1, look, inventory, score });
  expect(first.implausible.ruling).toEqual({
    changed: false,
    reason: "That action has no supported effect here.",
    disclosure,
  });
  expect(first.retried).toEqual({ status: 409, reason: "duplicate-action" });
  expect(first.marked.turn).toBe(2);
  const ruling = {
    changed: true,
    reason: "The tool left a mark on the target.",
    mark: 1,
    disclosure,
  };
  expect(first.marked.ruling).toEqual(ruling);
  const desk = (answer: { look: { entities: { id: string }[] } }) =>
    answer.look.entities.find((item) => item.id === pair.targetId);
  const plain = {
    id: pair.targetId,
    name: "Desk",
    description: "A chart desk bolted to the floor.",
  };
  const marked = { ...plain, description: `${plain.description} It bears a light mark.` };
  expect(desk(first.answer)).toEqual(plain);
  expect(desk(first.implausible)).toEqual(plain);
  expect(desk(first.marked)).toEqual(marked);
  expect(first.decoded).toEqual(ruling);
  expect(first.spent).toMatchObject({
    turn: 2,
    refusal: { code: "referee-budget", reason: expect.any(String) },
  });
  expect(first.spent).not.toHaveProperty("ruling");
  expect(first.position).toBe(3);
  expect(first.why).toEqual({
    event: {
      kind: "action",
      action: { kind: "referee", action: scratch, ...pair },
      place: "Lighthouse hall",
      ruling,
    },
  });
  expect(prompts).toHaveLength(2);
  expect(prompts.join("")).not.toContain(first.token);
  expect(prompts.join("")).not.toContain(first.guestId);

  const second = await world("replay.mjs", [first.gameId, first.token]);
  expect(second.current.turn).toBe(2);
  expect(second.current.look).toEqual(first.marked.look);
  expect(desk(second.current)).toEqual(marked);
  expect(second.journal.filter((entry: { kind: string }) => entry.kind === "action")).toEqual([
    {
      kind: "action",
      action: { kind: "referee", action: gold, ...pair },
      place: "Lighthouse hall",
      ruling: first.implausible.ruling,
    },
    {
      kind: "action",
      action: { kind: "referee", action: scratch, ...pair },
      place: "Lighthouse hall",
      ruling,
    },
  ]);
  expect(second.off).toMatchObject({
    turn: 2,
    refusal: { code: "referee-off", reason: expect.any(String) },
  });
  expect(second.after).toEqual(second.current);
  expect(desk(second.after)).toEqual(marked);
  expect(prompts).toHaveLength(2);

  const recorded = await world("words.mjs", [], `http://127.0.0.1:${address.port}`);
  expect(prompts).toHaveLength(4);
  const offline = await world("words.mjs", [], undefined, {
    [scratch]: { kind: "mark", grade: 1, ...pair },
  });
  expect(prompts).toHaveLength(4);
  for (const result of [recorded, offline]) {
    expect(result.marked.ruling).toEqual({ ...ruling, ...pair });
    expect(desk(result.marked)).toEqual(marked);
    expect(result.refused).toMatchObject({
      turn: 1,
      refusal: { code: "referee-unavailable", reason: "The referee could not decide this action." },
    });
    expect(result.refused).not.toHaveProperty("ruling");
    expect(desk(result.refused)).toEqual(marked);
    expect(result.journal.filter((entry: { kind: string }) => entry.kind === "action")).toEqual([
      {
        kind: "action",
        action: { kind: "referee", action: scratch },
        place: "Lighthouse hall",
        ruling: { ...ruling, ...pair },
      },
    ]);
  }
}, 240_000);
