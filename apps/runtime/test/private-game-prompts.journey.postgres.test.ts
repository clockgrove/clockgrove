// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: The packed client opens audited private model requests only within the current
//   owner's ceiling and the game's lifetime.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { writeLighthouseGame } from "../../../packages/simulator/test/fixtures/winnability.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import { type LocalWorldReady, runLocalWorld } from "../local/world.js";

const run = promisify(execFile);
const play = `
import { PrivateGameClient, playPrivateGameTurn } from "@clockgrove/client";
const [, , origin, scopeJson, existing] = process.argv;
const scope = JSON.parse(scopeJson);
const owner = process.env.LOCAL_OWNER;
const words = "go north";
const client = new PrivateGameClient(origin);
const refusal = ({status, reason}) => [status, reason];
if (existing) {
  console.log(JSON.stringify(await client.inspectPrompt(scope, existing, "2.2", owner).catch(refusal)));
} else {
  const {answer: {gameId}, token} = await client.start();
  const calls = origin + "/v1/private-games/" + gameId + "/calls";
  const usage = {servedModel: "fixture", inputTokens: 10, outputTokens: 2,
    costUsd: null, latencyMs: 12, firstTextMs: null};
  const question = {type: "choice", options: {north: null, south: null}};
  const state = words.padEnd(8192 - JSON.stringify(question).length, ".");
  const model = {requestedModel: "fixture", privacyClass: "conversation"};
  const {text} = await playPrivateGameTurn({
    origin, gameId, token, note: {tool: "move", app: "text", version: "1", words},
    async decide(call) {
      const exit = await call({...model, feature: "decision", request: {state, question},
        execute: async input => ({...usage, value: JSON.parse(input).state.startsWith("go north") ? "north" : "south"})});
      return {kind: "move", exit};
    },
    async answer(answer, call) {
      const reply = await call({...model, feature: "reply", request: words + ": " + answer.outcome,
        execute: async input => ({...usage, value: "Keeper heard " + input})});
      await call({...model, feature: "reflection", privacyClass: "private_cognition", request: "Remember " + reply,
        execute: async input => ({...usage, value: input.length})});
      return reply;
    }
  });
  const page = await fetch(calls + "?after=1", {headers: {authorization: "Bearer " + owner}});
  const {calls: [turn]} = await page.json();
  const opened = [];
  for (const {callId} of turn.modelCalls) opened.push(await client.inspectPrompt(scope, gameId, callId, owner));
  const denied = await client.inspectPrompt(scope, gameId, "2.1", token).catch(refusal);
  console.log(JSON.stringify({gameId, models: turn.modelCalls, opened, denied, text}));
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
  let sql!: (text: string) => Promise<string>;
  const original = database.withDisposableDatabase;
  const capture = vi
    .spyOn(database, "withDisposableDatabase")
    .mockImplementation((operation: (value: unknown) => Promise<unknown>, options: unknown) =>
      original(
        async (fixture: { tools: { psql: string }; environment: Record<string, string> }) => {
          sql = (text) => database.psqlQuery(fixture.tools, fixture.environment, text);
          return operation(fixture);
        },
        options,
      ),
    );
  onTestFinished(() => capture.mockRestore());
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
      const result = await run(
        process.execPath,
        [script, world.origin, JSON.stringify(world.scope), ...args],
        {
          cwd: work,
          env: { ...process.env, LOCAL_OWNER: world.owner.credential },
        },
      );
      return JSON.parse(result.stdout);
    };
    const { gameId, models, opened, denied, text } = await invoke();
    expect(text).toBe("Keeper heard go north: won");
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
      { ...metrics, feature: "decision", callId: "2.1" },
      { ...metrics, feature: "reply", callId: "2.2" },
      { ...metrics, feature: "reflection", callId: "2.3" },
    ]);
    const view = (callId: string, privacyClass: string, text: string | null) => ({
      entry: { runId: `private:${gameId}:${callId}` },
      runs: [
        {
          runId: `private:${gameId}:${callId}`,
          rootRunId: `private:${gameId}:${callId}`,
          sessionId: gameId,
          turn: 2,
          inputRevision: 2,
          inputMessageId: "2",
          actorId: "private-game",
          personaId: "private-game",
          principalId: expect.stringMatching(/^[a-f0-9]{64}$/u),
          activation: "private_game_call",
          parentRunId: null,
          parentStep: null,
          outcomeCode: null,
          model: "fixture",
          promptVersion: "1",
          summary: models[Number(callId.slice(2)) - 1].feature,
          status: "completed",
          stepCount: 0,
          steps: [],
          startedAt: new Date(0).toISOString(),
          endedAt: new Date(0).toISOString(),
          prompt: { artifactId: callId, privacyClass, text },
          withheldReason: text === null ? privacyClass : null,
          wordLength: 8,
        },
      ],
    });
    const question = '{"type":"choice","options":{"north":null,"south":null}}';
    const stateText = "go north".padEnd(8192 - question.length, ".");
    expect(opened).toEqual([
      view("2.1", "conversation", `{"state":"${stateText}","question":${question}}`),
      view("2.2", "conversation", "go north: won"),
      view("2.3", "private_cognition", null),
    ]);
    expect(denied).toEqual([403, "authorization_refused"]);
    conversation = false;
    const day = 24 * 3_600_000;
    now = day;
    expect(await invoke(gameId)).toEqual(view("2.2", "conversation", null));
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
      (
        await sql(`SELECT string_agg(reason_code, ',' ORDER BY access_id)
      FROM clockgrove.inspector_accesses WHERE subject='agent-runs'
      AND principal_id='principal-runtime' AND decision='allow'`)
      ).trim(),
    ).toBe("served,served,served,served,not-found");
    // Fill the remaining shared hourly allowance (02_authority.sql) with another subject.
    await sql(`INSERT INTO clockgrove.inspector_accesses
      (tenant_id, principal_id, world_id, timeline_id, space_id, decision, reason_code, subject)
      SELECT tenant_id, principal_id, world_id, timeline_id, space_id, 'allow', 'served', 'client-view'
      FROM (SELECT * FROM clockgrove.inspector_accesses WHERE subject='agent-runs' LIMIT 1) a
      CROSS JOIN generate_series(1, 295)`);
    expect(await invoke(gameId)).toEqual([429, "inspection_rate_limited"]);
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
      { operation: "prompt:2.2", decision: "withheld" },
      { operation: "prompt:2.2", decision: "deny" },
    ]);
  } finally {
    stop.resolve();
    await running;
  }
}, 240_000);
