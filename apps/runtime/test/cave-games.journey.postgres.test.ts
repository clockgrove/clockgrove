import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempDisposableSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { decodePrivateGameStart } from "../../../packages/client/src/index.js";
import { openCaveBoard } from "../local/cave-boards.js";
import { createTestIssuer } from "../local/test-issuer.js";
import { bundleLocalWorker, type LocalWorldReady, runLocalWorld } from "../local/world.js";
import { localWorldSource, privateGameDefinition } from "../local/world-pack.js";
import { call } from "./private-game-http.js";

const run = promisify(execFile);

// Played under Node beside the packed client, so the light is decoded by what `@clockgrove/client` publishes.
const lightPlayer = `
import { decodePrivateGameLight } from "@clockgrove/client";
const origin = process.argv[2];
async function call(path, token, body) {
  const response = await fetch(origin + "/v1/private-games" + path, {
    method: body ? "POST" : "GET",
    ...(token ? { headers: { authorization: "Bearer " + token } } : {}),
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (response.status !== 200) throw new Error(path + " answered " + response.status);
  return response.json();
}
const seen = (answer) => ({ place: answer.look.name, light: decodePrivateGameLight(answer.light) });
const start = await call("", undefined, {});
const id = start.answer.gameId;
const hut = seen(start.answer);
const refused = [];
const lantern = "bellwater.lantern";
for (const action of [
  { kind: "pickup", objectId: lantern },
  { kind: "pickup", objectId: "bellwater.key" },
  ...["mouth", "stairs", "ledge", "gallery", "span"].map((exit) => ({ kind: "move", exit })),
  { kind: "light", target: lantern },
  { kind: "move", exit: "kiln" },
]) {
  if ((await call("/" + id + "/act", start.token, action)).refusal) refused.push(action.kind);
}
const carried = seen(await call("/" + id, start.token));
const out = await call("/" + id + "/act", start.token, { kind: "extinguish", target: lantern });
if (out.refusal) refused.push("extinguish");
console.log(JSON.stringify({ hut, carried, dark: seen(out), refused }));
`;

it("isolates private caves and journals one signed-in winner of a shared treasure race across restarts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cave-world-"));
  try {
    const workerScript = await bundleLocalWorker(directory);
    const build = join(import.meta.dirname, "../../../packages/client/release/pack.mjs");
    const { stdout: packed } = await run(process.execPath, [build, join(directory, "out")]);
    const installed = join(directory, "node_modules/@clockgrove/client");
    await mkdir(installed, { recursive: true });
    const tarball = packed.trim().split("\n").at(-1) ?? "";
    await run("tar", ["-xzf", tarball, "--strip-components=1", "-C", installed]);
    const player = join(directory, "light.mjs");
    await writeFile(player, lightPlayer);
    const store = join(directory, "state");
    const pack = join(import.meta.dirname, "../../../examples/world-packs/bellwater");
    async function install(
      caveMode: "private" | "shared",
      play: (world: LocalWorldReady) => Promise<void>,
      gatewayOrigin?: string,
      privateGameOwnerConversation?: boolean,
    ) {
      const stop = Promise.withResolvers<void>();
      const ready = Promise.withResolvers<LocalWorldReady>();
      const running = runLocalWorld(
        {
          pack,
          caveMode,
          workerScript,
          ...(privateGameOwnerConversation === false ? { privateGameOwnerConversation } : {}),
          // Loopback tariff (spend.ts): 50 per token, reserve 1,024 after two one-token replies.
          ...(gatewayOrigin ? { gatewayOrigin, spendCapMicrousd: 50 * (1024 + 2) } : {}),
          privateGameDirectory: store,
          port: 0,
          sessionMs: 5 * 60_000, // Same local session as private-game-http.ts.
        },
        ready.resolve,
        stop.promise,
        gatewayOrigin ? crypto.randomUUID() : "",
      );
      try {
        await play(
          await Promise.race([
            ready.promise,
            running.then(() => {
              throw new Error("Stopped before ready");
            }),
          ]),
        );
      } finally {
        stop.resolve();
        await running;
      }
    }
    let live: string[] = [];
    let rejected: string[] = [];
    const prompts: string[] = [];
    const gateway = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      prompts.push(body);
      const trust = body.includes("hermit.trust");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          answers: {
            q: {
              type: "choice",
              choice: rejected.length ? "invented" : trust ? "trust" : "pass",
              probabilities: trust ? { trust: 1, doubt: 0 } : { exchange_0: 0, pass: 1 },
            },
          },
          usage: { inputTokens: 10, outputTokens: 1 },
        }),
      );
    });
    try {
      gateway.listen(0, "127.0.0.1");
      await once(gateway, "listening");
      const address = gateway.address();
      if (!address || typeof address === "string") throw new Error("missing gateway port");
      await install(
        "private",
        async ({ origin, owner }) => {
          const start = await call(origin, "", undefined, {});
          live = [start.answer.gameId, start.token];
          const talked = await call(origin, `/${live[0]}/act`, live[1], {
            kind: "talk",
            characterId: "bellwater.hermit",
          });
          expect(talked.speech[0].text).toMatch(/^I trust you[.]/);
          // The player hears only what acted in the hut; the owner reads every choice by id.
          expect(talked.explanations).toEqual(["The hermit trusts you."]);
          expect(
            (await call(origin, `/${live[0]}/why?decisions=2`, owner.credential)).explanations,
          ).toEqual([
            `bellwater.hermit (Model choice): Trust ${talked.guestId}. The fork is missing.`,
            "bellwater.tinker walked to bellwater.gallery, the next stop on his patrol.",
            "bellwater.tinker (Model choice): Leave everything in place.",
          ]);
          expect(prompts.join("")).not.toContain(start.answer.guestId);
          expect(prompts.join("")).not.toContain(live[1]);
          const second = await call(origin, "", undefined, {});
          rejected = [second.answer.gameId, second.token];
          const invalid = await call(origin, `/${rejected[0]}/act`, rejected[1], { kind: "wait" });
          // The exchange happens in the gallery, out of the waiting player's sight.
          expect(invalid).not.toHaveProperty("explanations");
          const decided = async (gameId: string) =>
            (await call(origin, `/${gameId}/why?decisions=2`, owner.credential)).explanations;
          expect((await decided(rejected[0]!))[1]).toBe(
            "bellwater.tinker (Invalid choice, using the fallback): Take the tide bell (ring) to the Choir of cups and leave the pin in the Casting gallery.",
          );
          expect(JSON.stringify(invalid)).not.toContain("invented");
          const other = await call(origin, "", undefined, {});
          await call(origin, `/${other.answer.gameId}/act`, other.token, { kind: "wait" });
          expect((await decided(other.answer.gameId))[1]).toMatch(
            /^bellwater[.]tinker [(]Model unavailable, using the fallback[)]: Take the tide bell/u,
          );
          // A committed action ID is refused before the chooser asks again: the first wait of a
          // fresh game meets the tinker's choice, and its retry asks no one.
          const spend = async () =>
            (await (
              await fetch(`${origin}/v1/runtime/spend`, {
                headers: { authorization: `Bearer ${owner.credential}` },
              })
            ).json()) as { spentMicrousd: number; refusedCalls: number };
          const fresh = await call(origin, "", undefined, {});
          const retried = `/${fresh.answer.gameId}/act?actionId=${crypto.randomUUID()}`;
          await call(origin, retried, fresh.token, { kind: "wait" });
          expect(await call(origin, retried, fresh.token, { kind: "wait" }, 409)).toEqual({
            error: "duplicate-action",
          });
          expect(await spend()).toMatchObject({ spentMicrousd: 150, refusedCalls: 2 });
          expect(prompts).toHaveLength(3);
          // A malformed action ID is refused before any character is asked.
          expect(
            await call(
              origin,
              `/${fresh.answer.gameId}/act?actionId=bad`,
              fresh.token,
              {
                kind: "wait",
              },
              400,
            ),
          ).toEqual({ error: "invalid-action-id" });
          expect(prompts).toHaveLength(3);
        },
        `http://127.0.0.1:${address.port}`,
      );
    } finally {
      gateway.close();
    }
    let guest: string;
    await install(
      "private",
      async ({ origin, owner }) => {
        // The talk is the game's second journal entry, after its start.
        const resumed = await call(origin, `/${live[0]}/why?decisions=2`, live[1]);
        expect(resumed.explanations).toEqual(["The hermit trusts you."]);
        const operator = await call(origin, `/${live[0]}/why?decisions=2`, owner.credential);
        expect(operator.explanations[2]).toBe(
          "bellwater.tinker (Model choice): Leave everything in place.",
        );
        // Nothing acted in the waiting player's room, so they have no reasons to read.
        await call(origin, `/${rejected[0]}/why?decisions=2`, rejected[1], undefined, 404);
        expect(
          (await call(origin, `/${rejected[0]}/why?decisions=2`, owner.credential)).explanations[1],
        ).toBe(
          "bellwater.tinker (Invalid choice, using the fallback): Take the tide bell (ring) to the Choir of cups and leave the pin in the Casting gallery.",
        );
        const start = await call(origin, "", undefined, {});
        guest = start.token;
        const id = start.answer.gameId;
        expect(start.answer.narrator).toEqual({
          defaultId: "documentary",
          voices: [
            {
              id: "documentary",
              style:
                "Formal British documentary commentary. Keep a measured pace and a dry wit. Let understatement do the work.",
            },
            { id: "plain", style: "Use short, direct sentences and everyday words." },
          ],
        });
        const other = await call(origin, "", undefined, {});
        const lantern = { kind: "pickup", objectId: "bellwater.lantern" };
        await call(origin, `/${id}/act`, guest, lantern);
        expect((await call(origin, `/${id}`, guest)).inventory).toMatchObject([
          { id: "bellwater.lantern" },
        ]);
        const otherId = other.answer.gameId;
        expect((await call(origin, `/${otherId}`, other.token)).inventory).toEqual([]);
        expect(await call(origin, `/${otherId}/act`, other.token, lantern)).not.toHaveProperty(
          "refusal",
        );

        // A refused turn wakes a waiting reader, which waits on to its own deadline.
        const after = (await call(origin, `/${id}/journal`, guest)).journal.length;
        const began = Date.now();
        const quiet = call(origin, `/${id}/perceptions?after=${after}&waitMs=1500`, guest);
        await new Promise((resolve) => setTimeout(resolve, 100));
        const unknown = { kind: "talk", characterId: "bellwater.nobody" };
        expect((await call(origin, `/${id}/act`, guest, unknown)).refusal.code).toBe(
          "unknown-character",
        );
        expect((await quiet).perceptions).toEqual([]);
        expect(Date.now() - began).toBeGreaterThanOrEqual(1400);

        // An owner without conversation access never reads the player's own words.
        const words = { kind: "say", text: "My secret plan." };
        expect((await call(origin, `/${id}/act`, guest, words)).speech[0].text).toBe(
          "My secret plan.",
        );
        const heard = await call(origin, `/${id}/perceptions?after=${after}`, guest);
        expect(heard.perceptions[0].perception.text).toBe("My secret plan.");
        const inspected = await call(origin, `/${id}/perceptions?after=${after}`, owner.credential);
        expect(inspected.perceptions[0].perception).toMatchObject({
          kind: "speech",
          speaker: { kind: "visitor" },
          text: "redacted",
        });
        const journal = await call(origin, `/${id}/journal`, owner.credential);
        expect(JSON.stringify(journal)).not.toContain("secret");
        const recap = await call(origin, `/${id}/recap`, guest);
        expect(JSON.stringify(recap)).toContain("My secret plan.");

        // The packed client decodes the cave's daylight, lantern and dark from its answers.
        const { stdout } = await run(process.execPath, [player, origin], { cwd: directory });
        expect(JSON.parse(stdout)).toEqual({
          hut: { place: "Sounding hut", light: "daylight" },
          carried: { place: "Drowned kiln", light: "lantern" },
          dark: { place: "Drowned kiln", light: "dark" },
          refused: [],
        });
      },
      undefined,
      false,
    );
    let winner = "";
    let boardId = "";
    await install("shared", async ({ origin, owner, player }) => {
      await call(origin, "", undefined, {}, 401);
      await call(origin, "", guest, {}, 401);
      const people = [owner.credential, player.credential];
      let board = "";
      for (const token of people) {
        const { answer, howTo, suggestions } = decodePrivateGameStart(
          await call(origin, "", token, {}),
        );
        expect(answer.mode).toBe("shared");
        expect(answer.look.ok && answer.look.selfId).toBe(answer.guestId);
        expect(howTo?.trim().split(/\s+/u).length).toBeLessThan(80);
        expect(suggestions).toEqual([
          { kind: "status", characterId: answer.guestId },
          { kind: "inventory", characterId: answer.guestId },
          { kind: "examine", objectId: answer.look.ok && answer.look.entities[0]?.id },
        ]);
        for (const suggestion of suggestions!)
          expect(await call(origin, `/${answer.gameId}/act`, token, suggestion)).toEqual(answer);
        await call(
          origin,
          `/${answer.gameId}/act`,
          token,
          { kind: "status", characterId: "someone-else" },
          400,
        );
        board ||= answer.gameId;
        expect(answer.gameId).toBe(board);
        for (const exit of ["mouth", "seep", "choir"])
          expect(
            await call(origin, `/${board}/act`, token, { kind: "move", exit }),
          ).not.toHaveProperty("refusal");
      }
      // Through the Miniflare binding, a feed wait still answers by its own deadline.
      const began = Date.now();
      const quiet = await call(
        origin,
        `/${board}/perceptions?after=99&waitMs=300`,
        owner.credential,
      );
      expect(quiet).toEqual({ perceptions: [] });
      expect(Date.now() - began).toBeGreaterThanOrEqual(250);
      expect(Date.now() - began).toBeLessThan(5000);
      await call(origin, `/${board}/journal`, owner.credential, undefined, 404);
      await call(origin, `/${board}/why?decisions=1`, player.credential, undefined, 404);
      const why = await call(origin, `/${board}/why?decisions=1`, owner.credential);
      // The first turn is the owner's; the collector's models-off choice happened out of their
      // sight, so they read no reasons and none of the operator's words.
      expect(why).toEqual({ explanations: [] });
      const bell = { kind: "pickup", objectId: "bellwater.bell" };
      await call(
        origin,
        `/${board}/act`,
        player.credential,
        { ...bell, actor: "principal-runtime" },
        400,
      );
      const race = await Promise.all(
        people.map((token) => call(origin, `/${board}/act`, token, bell)),
      );
      expect(race.map((r) => "refusal" in r).sort()).toEqual([false, true]);
      winner = "refusal" in race[0] ? "principal-player" : "principal-runtime";
      boardId = board;
    });
    await install("shared", async ({ origin, player }) => {
      const answer = await call(origin, `/${boardId}`, player.credential);
      expect(answer.look.name).toBe("Choir of cups");
      expect(answer.inventory).toMatchObject(
        winner === "principal-player" ? [{ id: "bellwater.bell" }] : [],
      );
    });
    const [scope] = await readdir(store);
    if (!scope) throw new Error("missing cave installation");
    using db = new DatabaseSync(join(store, scope, "caves.sqlite"), { readOnly: true });
    const row = db.prepare("SELECT journal FROM caves WHERE board = 'shared'").get();
    const journal = JSON.parse(String(row?.journal));
    expect(journal.map((r: { actor: string; command: string }) => [r.actor, r.command])).toEqual([
      ["principal-runtime", "go mouth"],
      ["principal-runtime", "go seep"],
      ["principal-runtime", "go choir"],
      ["principal-player", "go mouth"],
      ["principal-player", "go seep"],
      ["principal-player", "go choir"],
      [winner, "take tide bell"],
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("denies a live turn and a queued read when shared membership lapses during the choice", async () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "cave-revocation-"));
  const source = await localWorldSource(
    join(import.meta.dirname, "../../../examples/world-packs/bellwater"),
  );
  const issuer = await createTestIssuer();
  const games = openCaveBoard({
    directory: directory.path,
    definition: (await privateGameDefinition(source))!.definition,
    now: Date.now,
    issuers: [issuer.setting],
    keys: {},
  });
  try {
    const choosing = Promise.withResolvers<void>();
    const admitted = Promise.withResolvers<void>();
    let active = true;
    let waiting = false;
    const handle = games.bind(
      async () => decodeOpaqueId("identity-runtime", "ExternalIdentityId"),
      async () => {
        if (waiting) admitted.resolve();
        return active ? "principal-runtime" : undefined;
      },
      () => async () => {
        choosing.resolve();
        await admitted.promise;
        return null;
      },
    );
    const headers = { authorization: `Bearer ${await issuer.mint("visitor")}` };
    const opened = await handle(
      new Request("http://localhost/v1/private-games", { method: "POST", headers }),
    );
    expect(opened.status).toBe(200);
    const root = `http://localhost/v1/private-games/${((await opened.json()) as { answer: { gameId: string } }).answer.gameId}`;
    const turn = handle(
      new Request(`${root}/act`, {
        method: "POST",
        headers,
        body: JSON.stringify({ kind: "wait" }),
      }),
    );
    await choosing.promise;
    waiting = true;
    const read = handle(new Request(root, { headers }));
    await admitted.promise;
    active = false;
    expect((await turn).status).toBe(403);
    expect((await read).status).toBe(403);
    active = true;
    expect(await (await handle(new Request(root, { headers }))).json()).toMatchObject({ turn: 0 });
  } finally {
    games.close();
  }
});

it("uses a turn's action ID when another host's turn wins the board, and keeps who came", async () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "cave-hosts-"));
  const source = await localWorldSource(
    join(import.meta.dirname, "../../../examples/world-packs/bellwater"),
  );
  const issuer = await createTestIssuer();
  const definition = (await privateGameDefinition(source))!.definition;
  const open = () =>
    openCaveBoard({
      directory: directory.path,
      definition,
      now: Date.now,
      issuers: [issuer.setting],
      keys: {},
    });
  const [first, second] = [open(), open()];
  try {
    const choosing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const identity = async () => decodeOpaqueId("identity-runtime", "ExternalIdentityId");
    const live = first.bind(
      identity,
      async () => "principal-live",
      () => async () => {
        choosing.resolve();
        await release.promise;
        return null;
      },
    );
    const other = second.bind(identity, async () => "principal-other");
    const headers = { authorization: `Bearer ${await issuer.mint("visitor")}` };
    const send = (handle: typeof live, path: string, body?: object) =>
      handle(
        new Request(`http://localhost/v1/private-games${path}`, {
          method: body ? "POST" : "GET",
          headers,
          ...(body && { body: JSON.stringify(body) }),
        }),
      );
    const opened = (await (await send(other, "", {})).json()) as { answer: { gameId: string } };
    const board = `/${opened.answer.gameId}`;
    const wait = { kind: "wait" };
    const actionId = crypto.randomUUID();
    const lost = send(live, `${board}/act?actionId=${actionId}`, wait);
    await choosing.promise;
    expect((await send(other, `${board}/act`, wait)).status).toBe(200);
    release.resolve();
    const refused = (await (await lost).json()) as { refusal: { code: string } };
    expect(refused.refusal.code).toBe("board-changed");
    // The lost turn's ID is used: a wait under it is a duplicate and moves nothing.
    expect(await (await send(live, `${board}/act?actionId=${actionId}`, wait)).json()).toEqual({
      error: "duplicate-action",
    });
    expect(await (await send(other, board)).json()).toMatchObject({ turn: 1 });
    // Each visitor who came to the board is kept as a member beside its journal.
    const db = new DatabaseSync(join(directory.path, "caves.sqlite"));
    const members = db.prepare("SELECT subject, at FROM cave_members ORDER BY subject").all();
    db.close();
    expect(members.map((row) => ({ ...row }))).toEqual([
      { subject: "principal-live", at: 0 },
      { subject: "principal-other", at: 0 },
    ]);
  } finally {
    first.close();
    second.close();
  }
});

it("projects, deduplicates, keeps alive and answers a shared feed wait by its arrival deadline", async () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "cave-deadline-"));
  const source = await localWorldSource(
    join(import.meta.dirname, "../../../examples/world-packs/bellwater"),
  );
  const issuer = await createTestIssuer();
  // The test's own clock, which a busy machine doesn't move: an authorization costs `step` of it
  // while `slow` is set, and each of the mover's turns below costs `tick`.
  const started = Date.now();
  let offset = 0;
  let slow = false;
  const step = 200;
  const tick = 30;
  const clock = () => started + offset;
  const games = openCaveBoard({
    directory: directory.path,
    definition: (await privateGameDefinition(source))!.definition,
    now: clock,
    issuers: [issuer.setting],
    keys: {},
  });
  const member = (principal: string) =>
    games.bind(
      async () => decodeOpaqueId("identity-runtime", "ExternalIdentityId"),
      async () => {
        if (slow && principal === "principal-reader") offset += step;
        return principal;
      },
    );
  const [reader, mover] = [member("principal-reader"), member("principal-mover")];
  const headers = { authorization: `Bearer ${await issuer.mint("visitor")}` };
  const send = async (handle: typeof reader, path: string, body?: object) => {
    const response = await handle(
      new Request(`http://localhost/v1/private-games${path}`, {
        method: body ? "POST" : "GET",
        headers,
        ...(body && { body: JSON.stringify(body) }),
      }),
    );
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  };
  try {
    const opened = await send(mover, "", {});
    const board = `/${opened.body.answer.gameId}`;
    // Members see the player's projection: no space IDs or exit destinations.
    expect(opened.body.answer.look).not.toHaveProperty("spaceId");
    expect(Object.keys(opened.body.answer.look.exits[0]).sort()).toEqual(["name"]);
    const actionId = crypto.randomUUID();
    const wait = { kind: "wait" };
    expect((await send(mover, `${board}/act?actionId=${actionId}`, wait)).status).toBe(200);
    expect((await send(mover, `${board}/act?actionId=${actionId}`, wait)).body).toEqual({
      error: "duplicate-action",
    });
    expect((await send(mover, board)).body.turn).toBe(1);
    // A refused turn uses its action ID too: a wait under it is a duplicate and moves nothing.
    const refusedId = crypto.randomUUID();
    const nowhere = await send(mover, `${board}/act?actionId=${refusedId}`, {
      kind: "move",
      exit: "nowhere",
    });
    expect(nowhere.body.refusal.code).toBe("no-exit");
    expect(await send(mover, `${board}/act?actionId=${refusedId}`, wait)).toEqual({
      status: 409,
      body: { error: "duplicate-action" },
    });
    expect((await send(mover, board)).body.turn).toBe(1);
    // A read keeps the board alive a year from the read, not from the last turn.
    offset += 364 * 24 * 3_600_000;
    expect((await send(reader, board)).status).toBe(200);
    offset += 2 * 24 * 3_600_000;
    expect((await send(reader, board)).status).toBe(200);

    // Every wake comes back empty for the reader, and each retry costs `step`.
    slow = true;
    const waitMs = 1000;
    const arrived = clock();
    let settledAt: number | undefined;
    const quiet = send(reader, `${board}/perceptions?after=0&waitMs=${waitMs}`).finally(() => {
      settledAt = clock();
    });
    for (let i = 0; i < 100 && settledAt === undefined; i++) {
      await new Promise((resolve) => setTimeout(resolve, tick));
      offset += tick;
      if (settledAt === undefined) await send(mover, `${board}/act`, wait);
    }
    expect((await quiet).body).toEqual({ perceptions: [] });
    // No later than its deadline plus one retry's processing and the turn that woke it.
    expect(settledAt! - arrived).toBeGreaterThanOrEqual(waitMs);
    expect(settledAt! - arrived).toBeLessThanOrEqual(waitMs + step + tick);
  } finally {
    games.close();
  }
});

it("lists who came during a live choice, and never another game's people under an expired game's ID", async () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "cave-people-"));
  const source = await localWorldSource(
    join(import.meta.dirname, "../../../examples/world-packs/bellwater"),
  );
  const issuer = await createTestIssuer();
  let offset = 0;
  const definition = (await privateGameDefinition(source))!.definition;
  const open = () =>
    openCaveBoard({
      directory: directory.path,
      definition,
      now: () => Date.now() + offset,
      issuers: [issuer.setting],
      keys: {},
    });
  // Bob comes through another host, whose turns don't queue behind Alice's.
  const [games, host] = [open(), open()];
  try {
    const identity = async () => decodeOpaqueId("identity-runtime", "ExternalIdentityId");
    const choosing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    // Runs at a turn's third authorization: the check after its character chose.
    let during: (() => Promise<void>) | undefined;
    let calls = 0;
    const alice = games.bind(
      identity,
      async () => {
        if (during && ++calls === 3) await during();
        return "principal-alice";
      },
      () => async () => {
        choosing.resolve();
        await release.promise;
        return null;
      },
    );
    const plain = (principal: string) => games.bind(identity, async () => principal);
    const headers = { authorization: `Bearer ${await issuer.mint("visitor")}` };
    const send = async (handle: typeof alice, path: string, body?: object) => {
      const response = await handle(
        new Request(`http://localhost/v1/private-games${path}`, {
          method: body ? "POST" : "GET",
          headers,
          ...(body && { body: JSON.stringify(body) }),
        }),
      );
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };
    const opened = await send(alice, "", {});
    const board = `/${opened.body.answer.gameId}`;
    const wait = { kind: "wait" };

    // Charlie comes, through a feed read, while Alice's character chooses.
    const turn = send(alice, `${board}/act`, wait);
    await choosing.promise;
    expect((await send(plain("principal-charlie"), `${board}/perceptions?after=0`)).status).toBe(
      200,
    );
    release.resolve();
    const answered = await turn;
    expect(answered.body.turn).toBe(1);
    const read = await send(alice, board);
    const visitors = (answer: Record<string, any>) =>
      answer.people.filter((person: { kind: string }) => person.kind === "visitor");
    expect(visitors(read.body)).toEqual([expect.objectContaining({ id: "principal-charlie" })]);
    expect(answered.body.people).toEqual(read.body.people);

    // Alice's board expires while her character chooses; Bob starts a new one.
    let replaced: Record<string, any> | undefined;
    during = async () => {
      offset += 366 * 24 * 3_600_000;
      replaced = await send(
        host.bind(identity, async () => "principal-bob"),
        "",
        {},
      );
    };
    expect(await send(alice, `${board}/act`, wait)).toEqual({
      status: 404,
      body: { error: "unknown-game" },
    });
    expect(replaced!.body.answer.gameId).not.toBe(opened.body.answer.gameId);
  } finally {
    games.close();
    host.close();
  }
});
