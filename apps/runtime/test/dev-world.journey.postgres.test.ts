// test-tier: 2
// test-seconds: 35.3
// test-claim: Runs pnpm dev:world for the plain-text client and an MCP installation, and leaves
//   nothing behind
// test-reason: Nightly (question 2): it proves a developer command (dev:world) end to end, our own
//   tooling, not the product.

import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { SceneProjectionClient, sceneSocket } from "../../../packages/client/src/index.js";
import { spawnDevWorld } from "./spawn-dev-world.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));

/** Resolves with the output once `pattern` appears in it; rejects if the process exits first. */
function waitFor(
  output: () => string,
  child: ReturnType<typeof spawn>,
  pattern: RegExp,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const check = () => {
      if (pattern.test(output())) {
        child.stdout?.off("data", check);
        child.off("exit", exited);
        resolve(output());
      }
    };
    const exited = (code: number | null) => reject(new Error(`exited ${code}\n${output()}`));
    child.stdout?.on("data", check);
    child.on("exit", exited);
    check();
  });
}

/** The status of the runtime-state inspection, which needs the owner's grant. */
async function runtimeState(
  origin: string,
  scope: Record<"tenantId" | "worldId" | "timelineId" | "spaceId", string>,
  credential: string,
): Promise<number> {
  const response = await fetch(new URL("/v1/runtime/runtime-state", origin), {
    method: "POST",
    headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
    body: JSON.stringify({ schemaVersion: 1, ...scope }),
  });
  await response.body?.cancel();
  return response.status;
}

/** One remote MCP installation request, as an owner tool sends it. */
async function mcp(
  origin: string,
  scope: Record<"tenantId" | "worldId" | "timelineId" | "spaceId", string>,
  credential: string,
  action: string,
  fields: object = {},
): Promise<{ status: number; body: any }> {
  const response = await fetch(new URL(`/v1/runtime/mcp/${action}`, origin), {
    method: "POST",
    headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
    body: JSON.stringify({ ...scope, commandId: crypto.randomUUID(), ...fields }),
  });
  return { status: response.status, body: await response.json() };
}

/** One local clock advance by `spanMs` or to `throughMs` simulated milliseconds (issue 679). */
async function advance(
  ready: { clock: { advance: string }; scope: object },
  credential: string,
  to: { spanMs: number } | { throughMs: number },
): Promise<{ status: number; body: any }> {
  let commands = 0;
  for (;;) {
    const response = await fetch(ready.clock.advance, {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify({ ...ready.scope, ...to }),
    });
    const body = (await response.json()) as { commands: number; complete: boolean };
    if (!response.ok || !("throughMs" in to)) return { status: response.status, body };
    commands += body.commands;
    if (body.complete !== false) return { status: response.status, body: { ...body, commands } };
  }
}

/** Resolves once `done()` holds, polling every 50 ms. */
async function until(done: () => boolean): Promise<void> {
  while (!done()) await new Promise((resolve) => setTimeout(resolve, 50));
}

/** The processes whose command line names `directory`. */
async function processesNaming(directory: string): Promise<string[]> {
  const named: string[] = [];
  for (const pid of (await readdir("/proc")).filter((name) => /^\d+$/u.test(name))) {
    const commandLine = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
    if (commandLine.includes(directory)) named.push(commandLine.replaceAll("\0", " "));
  }
  return named;
}

// `pnpm dev:world` serves the fixture world over the protocol alone: its one stdout line names the
// endpoint and credentials, the plain-text client connects with the player's and says something,
// and SIGTERM exits 0 with nothing left in its temporary directory and no process of its own. The
// owner installs, reviews and revokes the world's local MCP server through the protocol alone.
// These journeys use separate temporary roots, clusters and ports. Their CLI processes can run together.
it.concurrent("runs pnpm dev:world for the plain-text client and an MCP installation, and leaves nothing behind", async () => {
  const temporary = await mkdtemp(path.join(tmpdir(), "dev-world-run-"));
  const GAME_PAGE = "http://localhost:5173";
  const world = spawnDevWorld(temporary, ["--client-origin", GAME_PAGE]);
  let stdout = "";
  let stderr = "";
  world.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  world.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  const exited = new Promise<number | null>((resolve) => world.on("exit", resolve));
  try {
    await waitFor(() => stdout, world, /\n/u).catch((error) => {
      throw new Error(`${error.message}\n${stderr}`);
    });
    const ready = JSON.parse(stdout);
    const { origin, scope, owner, player } = ready;
    expect(ready).toEqual({
      event: "clockgrove.world.ready",
      version: 1,
      origin: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/u),
      mcpUrl: `${origin}/mcp`,
      scene: `${origin.replace("http:", "ws:")}/v1/projection`,
      scope: {
        tenantId: expect.any(String),
        worldId: expect.any(String),
        timelineId: expect.any(String),
        spaceId: "fixture.neighborhood",
      },
      spaces: ["fixture.neighborhood", "fixture.zz-household-store"],
      pack: {
        id: "clockgrove.fixture-hall",
        version: "1.8.0",
        contentHash: expect.stringMatching(/^[0-9a-f]{64}$/u),
      },
      seed: null,
      scenario: null,
      clock: { running: false, advance: `${origin}/v1/runtime/clock/advance` },
      owner: { principalId: "principal-runtime", credential: expect.any(String) },
      player: { principalId: "principal-player", credential: expect.any(String) },
      mcp: {
        anonymous: "https://mcp.fixture.clockgrove.test/anonymous",
        static: {
          url: "https://mcp.fixture.clockgrove.test/static",
          token: "local-mcp-fixture-token",
        },
        oauth: {
          url: "https://mcp.fixture.clockgrove.test/oauth",
          issuer: "https://mcp.fixture.clockgrove.test/issuer",
        },
      },
    });
    expect(owner.credential).not.toBe(player.credential);
    // The owner holds the inspection grant; the player is refused it.
    expect([
      await runtimeState(origin, scope, owner.credential),
      await runtimeState(origin, scope, player.credential),
    ]).toEqual([200, 403]);
    // Issue 671: the harness owner's directory lists each of the world's spaces exactly once.
    const directory = await fetch(new URL("/v1/runtime/world-directory", origin), {
      method: "POST",
      headers: { authorization: `Bearer ${owner.credential}` },
      body: '{"version":1}',
    });
    const { entries } = (await directory.json()) as { entries: (typeof scope)[] };
    expect(entries.map((entry) => entry.spaceId)).toEqual(ready.spaces);
    // A game page on the named origin may read the world's answers; another origin may not.
    const preflight = async (from: string, route = "/v1/connection-tickets") =>
      (
        await fetch(new URL(route, origin), {
          method: "OPTIONS",
          headers: { origin: from, "access-control-request-method": "POST" },
        })
      ).headers.get("access-control-allow-origin");
    expect([
      await preflight(GAME_PAGE),
      await preflight(GAME_PAGE, ready.clock.advance),
      await preflight("http://localhost:5174"),
    ]).toEqual([GAME_PAGE, GAME_PAGE, null]);

    // Remote MCP installation: list, install, consent to (review) and remove (revoke).
    const install = (action: string, fields?: object) =>
      mcp(origin, scope, owner.credential, action, fields);
    expect((await mcp(origin, scope, player.credential, "list")).status).toBe(403);
    expect(await install("list")).toEqual({ status: 200, body: { installations: [] } });
    expect(
      await install("connect", { installationId: "outside", url: "https://example.com/mcp" }),
    ).toEqual({ status: 400, body: { error: "private_or_unresolved_target" } });
    expect(
      await install("connect-static", {
        installationId: "fixture",
        url: ready.mcp.static.url,
        token: ready.mcp.static.token,
      }),
    ).toEqual({ status: 200, body: { ok: true } });
    const [installed] = (await install("list")).body.installations;
    expect(installed).toMatchObject({
      installation_id: "fixture",
      url: "https://mcp.fixture.clockgrove.test/static",
      status: "active",
      reviews: {},
    });
    const [lookup] = installed.snapshot.candidates;
    expect([installed.snapshot.candidates.length, lookup.kind, lookup.metadata.name]).toEqual([
      1,
      "tool",
      "lookup",
    ]);
    expect(
      await install("review", {
        installationId: "fixture",
        candidateId: lookup.id,
        schemaHash: lookup.schemaHash,
        protocolVersion: "2025-11-25",
        effectClass: "read",
        enabled: true,
      }),
    ).toEqual({ status: 200, body: { ok: true } });
    expect(Object.keys((await install("list")).body.installations[0].reviews)).toEqual([lookup.id]);
    expect((await install("revoke", { installationId: "fixture" })).status).toBe(200);
    expect((await install("list")).body.installations[0].status).toBe("revoked");
    expect(
      await install("connect", { installationId: "anonymous", url: ready.mcp.anonymous }),
    ).toEqual({ status: 200, body: { ok: true } });
    // OAuth: the authorization URL's state and the fixture issuer complete it with any code.
    const begun = await install("oauth-begin", {
      installationId: "oauth",
      url: ready.mcp.oauth.url,
    });
    expect(begun.status).toBe(200);
    const state = new URL(begun.body.authorizationUrl).searchParams.get("state");
    expect(
      await install("oauth-callback", {
        installationId: "oauth",
        state,
        iss: ready.mcp.oauth.issuer,
        code: "any",
      }),
    ).toEqual({ status: 200, body: { ok: true } });
    expect(
      (await install("list")).body.installations.find(
        (entry: { installation_id: string }) => entry.installation_id === "oauth",
      ),
    ).toMatchObject({ url: ready.mcp.oauth.url, status: "active" });

    const client = spawn(
      process.execPath,
      [
        "packages/client/bin/clockgrove-text.mjs",
        "--origin",
        origin,
        "--tenant",
        scope.tenantId,
        "--world",
        scope.worldId,
        "--timeline",
        scope.timelineId,
        "--space",
        scope.spaceId,
      ],
      {
        cwd: root,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, CLOCKGROVE_CREDENTIAL: player.credential },
      },
    );
    let printed = "";
    client.stdout.setEncoding("utf8").on("data", (chunk: string) => (printed += chunk));
    client.stderr.setEncoding("utf8").on("data", (chunk: string) => (printed += chunk));
    const clientExited = new Promise<number | null>((resolve) => client.on("exit", resolve));
    await waitFor(() => printed, client, /Scene fixture\.neighborhood, revision \d+/u);
    expect(printed).toContain("  fixture.keeper [cognitive] at 15000,8000");
    client.stdin.write("say fixture.keeper Good morning\n");
    await waitFor(() => printed, client, /fixture\.keeper said .* by principal-player\)/u);
    client.stdin.end("quit\n");
    expect(await clientExited).toBe(0);
    expect(printed).not.toContain(player.credential);
  } finally {
    if (world.exitCode === null) world.kill("SIGTERM");
  }
  expect(await exited, stderr).toBe(0);
  expect(stdout.split("\n")).toHaveLength(2);
  expect([await readdir(temporary), await processesNaming(temporary)]).toEqual([[], []]);
  await rm(temporary, { recursive: true });
}, 60_000);

// `--seed` through the command: the same seed provisions the same artifact, another seed another.
// The owner advances the paused clock one simulated day (issue 679); a client watching with the
// player's credential receives the patches on its one socket, and the same seed and advances give
// the same revisions. The player may not advance it. The last world's launcher is killed outright;
// the world still removes everything it made.
it.concurrent("starts the same world for the same --seed and advances it the same way", async () => {
  const hashes = [];
  const advances = [];
  for (const seed of ["client-test", "client-test", "another"]) {
    const temporary = await mkdtemp(path.join(tmpdir(), "dev-world-seed-"));
    const world = spawnDevWorld(temporary, ["--seed", seed]);
    let stdout = "";
    let stderr = "";
    world.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    world.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const exited = new Promise<number | null>((resolve) => world.on("exit", resolve));
    try {
      await waitFor(() => stdout, world, /\n/u).catch((error) => {
        throw new Error(`${error.message}\n${stderr}`);
      });
      const ready = JSON.parse(stdout);
      expect(ready.seed).toBe(seed);
      // The provisioned world answers its owner.
      expect(await runtimeState(ready.origin, ready.scope, ready.owner.credential)).toBe(200);
      hashes.push(ready.pack.contentHash);
      if (seed !== "another") {
        expect(await advance(ready, ready.player.credential, { spanMs: 1 })).toEqual({
          status: 403,
          body: { error: "authorization_refused" },
        });
        const statuses: string[] = [];
        const revisions: bigint[] = [];
        // The ready line's token lasts as long as the world, so the provider returns it each time.
        const credential = async () => ready.player.credential as string;
        const scene = new SceneProjectionClient(
          ready.scope,
          () => sceneSocket(ready.scope, credential, ready.origin),
          (status, living) => {
            statuses.push(status);
            if (status === "ready" && living !== undefined) revisions.push(BigInt(living.revision));
          },
        );
        await scene.connect();
        await until(() => revisions.length > 0);
        const snapshot = revisions[0] ?? 0n;
        // Half a day each: the fixture's night ends at 6 h and its first decision falls at 24 h.
        // The second names its absolute target, so repeating it (a retry after a 503) moves nothing.
        const day = { throughMs: 8_640_000_000 + 86_400_000 };
        const span = await advance(ready, ready.owner.credential, { spanMs: 43_200_000 });
        // One request may stop early on a slow machine; the absolute target finishes the same span.
        const half = await advance(ready, ready.owner.credential, {
          throughMs: 8_640_000_000 + 43_200_000,
        });
        half.body.commands += span.body.commands;
        const answers = [half, await advance(ready, ready.owner.credential, day)];
        for (const answer of [span, ...answers]) expect(answer).toMatchObject({ status: 200 });
        expect(await advance(ready, ready.owner.credential, day)).toEqual({
          status: 200,
          body: { ...answers[1]?.body, commands: 0, complete: true },
        });
        const last = BigInt(answers[1]?.body.revision);
        expect(last).toBeGreaterThan(snapshot);
        await until(() => revisions.at(-1) === last);
        scene.disconnect();
        // Every revision after the snapshot arrived as a patch on the first socket: no reconnect.
        expect(statuses.slice(statuses.indexOf("ready"))).not.toContain("connecting");
        expect(statuses).not.toContain("recovering");
        advances.push(answers.map(({ body }) => body));
      }
    } finally {
      if (world.exitCode === null) world.kill(seed === "another" ? "SIGKILL" : "SIGTERM");
    }
    if (seed === "another") {
      await exited;
      const deadline = Date.now() + 30_000;
      while ((await readdir(temporary)).length > 0 && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 250));
      expect([await readdir(temporary), await processesNaming(temporary)], stderr).toEqual([
        [],
        [],
      ]);
    } else expect(await exited, stderr).toBe(0);
    await rm(temporary, { recursive: true });
  }
  const [first, again, other] = hashes;
  expect(again).toBe(first);
  expect(other).not.toBe(first);
  expect(advances[0]?.[1]).toMatchObject({ simulationTime: String(8_640_000_000 + 86_400_000) });
  expect(advances[1]).toEqual(advances[0]);
}, 60_000);
