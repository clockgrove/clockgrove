import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { writeLighthouseGame } from "../../../packages/simulator/test/fixtures/winnability.js";
import { type LocalWorldReady, runLocalWorld } from "../local/world.js";

const run = promisify(execFile);
const play = `
import { PrivateGameClient } from "@clockgrove/client";
const [, , origin, existing] = process.argv;
const owner = process.env.LOCAL_OWNER;
const words = "go north";
const client = new PrivateGameClient(origin, (url, init) => {
  const request = new Request(url, init);
  if (request.url.endsWith("/act")) {
    const note = {tool: "move", app: "text", version: "1", words};
    request.headers.set("Clockgrove-Call", Buffer.from(JSON.stringify(note)).toString("base64url"));
  }
  return fetch(request);
});
const refusal = ({status, reason}) => [status, reason];
if (existing) {
  console.log(JSON.stringify(await client.inspectPrompt(existing, "2.1", owner).catch(refusal)));
} else {
  const {answer: {gameId}, token} = await client.start();
  const answer = await client.act(gameId, token, {kind: "move", exit: "north"});
  const calls = origin + "/v1/private-games/" + gameId + "/calls";
  const metrics = {requestedModel: "fixture", servedModel: "fixture", inputTokens: 10,
    outputTokens: 2, costUsd: null, latencyMs: 12, firstTextMs: null};
  const modelCalls = [
    {...metrics, feature: "reply", input: {privacyClass: "conversation", text: "Keeper hears: " + words}},
    {...metrics, feature: "decision", input: {privacyClass: "conversation",
      text: JSON.stringify({action: words, exit: "north"})}},
    {...metrics, feature: "reflection", input: {privacyClass: "private_cognition", text: "Keeper thinks"}},
  ];
  const completed = await fetch(calls + "/2/complete", {
    method: "POST", headers: {authorization: "Bearer " + token, "content-type": "application/json"},
    body: JSON.stringify({answerBytes: Buffer.byteLength(JSON.stringify(answer)), elapsedMs: 30, modelCalls})
  });
  if (!completed.ok) throw new Error("Completion failed " + completed.status);
  const page = await fetch(calls + "?after=1", {headers: {authorization: "Bearer " + owner}});
  const {calls: [turn]} = await page.json();
  const opened = [];
  for (const {callId} of turn.modelCalls) opened.push(await client.inspectPrompt(gameId, callId, owner));
  const denied = await client.inspectPrompt(gameId, "2.1", token).catch(refusal);
  console.log(JSON.stringify({gameId, models: turn.modelCalls, opened, denied}));
}
`;

it("audits private requests under the owner's current ceiling until game expiry", async ({
  onTestFinished,
}) => {
  const work = await mkdtemp(join(tmpdir(), "game-prompts-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const pack = join(work, "lighthouse");
  const when = { kind: "moved", spaceId: "beacon.gallery" };
  await writeLighthouseGame(
    pack,
    { points: [{ id: "charts", when }], win: { points: ["charts"] } },
    "cyclic",
  );
  const build = fileURLToPath(
    new URL("../../../packages/client/release/pack.mjs", import.meta.url),
  );
  const { stdout } = await run(process.execPath, [build, join(work, "out")]);
  const installed = join(work, "node_modules/@clockgrove/client");
  await mkdir(installed, { recursive: true });
  await run("tar", [
    "-xzf",
    stdout.trim().split("\n").at(-1)!,
    "--strip-components=1",
    "-C",
    installed,
  ]);
  const script = join(work, "play.mjs");
  await writeFile(script, play);

  const ready = Promise.withResolvers<LocalWorldReady>();
  const stop = Promise.withResolvers<void>();
  let now = 0;
  let conversation = true;
  const state = join(work, "state");
  const running = runLocalWorld(
    {
      pack,
      port: 0,
      privateGameNow: () => now,
      privateGameDirectory: state,
      get privateGameOwnerConversation() {
        return conversation;
      },
      sessionMs: 5 * 60_000,
    },
    ready.resolve,
    stop.promise,
  );
  try {
    const world = await Promise.race([ready.promise, running]);
    if (!world) throw new Error("Local world stopped before ready");
    const invoke = async (...args: string[]) => {
      const result = await run(process.execPath, [script, world.origin, ...args], {
        cwd: work,
        env: { ...process.env, LOCAL_OWNER: world.owner.credential },
      });
      return JSON.parse(result.stdout);
    };
    const { gameId, models, opened, denied } = await invoke();
    const metrics = {
      requestedModel: "fixture",
      servedModel: "fixture",
      inputTokens: 10,
      outputTokens: 2,
      costUsd: null,
      latencyMs: 12,
      firstTextMs: null,
    };
    expect(models).toEqual([
      { ...metrics, feature: "reply", callId: "2.1" },
      { ...metrics, feature: "decision", callId: "2.2" },
      { ...metrics, feature: "reflection", callId: "2.3" },
    ]);
    const view = (callId: string, privacyClass: string, text: string | null) => ({
      entry: { gameId, callId },
      runs: [
        {
          prompt: { artifactId: callId, privacyClass, text },
          withheldReason: text === null ? privacyClass : null,
          wordLength: 8,
        },
      ],
    });
    expect(opened).toEqual([
      view("2.1", "conversation", "Keeper hears: go north"),
      view("2.2", "conversation", '{"action":"go north","exit":"north"}'),
      view("2.3", "private_cognition", null),
    ]);
    expect(denied).toEqual([403, "authorization_refused"]);
    conversation = false;
    const day = 24 * 3_600_000;
    now = day;
    expect(await invoke(gameId)).toEqual(view("2.1", "conversation", null));
    const [scope] = await readdir(state);
    using db = new DatabaseSync(join(state, scope!, "games.sqlite"), { readOnly: true });
    const evidence = db.prepare(
      "SELECT sequence FROM game_calls WHERE game_id=? AND completion IS NOT NULL",
    );
    expect(evidence.all(gameId)).toEqual([{ sequence: 2 }]);
    now = 14 * day;
    expect(await invoke(gameId)).toEqual([404, "run_not_found"]);
    expect(evidence.all(gameId)).toEqual([]);
    expect(
      db
        .prepare(
          "SELECT operation, decision FROM read_audit WHERE game_id=? AND operation LIKE 'prompt:%' ORDER BY rowid",
        )
        .all(gameId),
    ).toEqual([
      { operation: "prompt:2.1", decision: "allow" },
      { operation: "prompt:2.2", decision: "allow" },
      { operation: "prompt:2.3", decision: "withheld" },
      { operation: "prompt:2.1", decision: "deny" },
      { operation: "prompt:2.1", decision: "withheld" },
      { operation: "prompt:2.1", decision: "deny" },
    ]);
  } finally {
    stop.resolve();
    await running;
  }
}, 240_000);
