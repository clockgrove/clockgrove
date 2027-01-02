// `pnpm dev:world` (issue 666): the engine's one command for running a local world. It provisions a
// world from a pack (the fixture world by default) in a local PostgreSQL cluster and serves it
// over the protocol alone with the production Worker in workerd; apps/runtime/local/world.ts does
// the work. When the world accepts connections it prints one JSON line on stdout, the only thing it
// prints there, with the origin, the scene endpoint, the scope and an owner's and a player's
// credential. With --scenario it first brings the world into one of the pack's named states
// (apps/runtime/local/scenario.ts). SIGINT, SIGTERM and SIGHUP (a closed terminal) stop the world and remove temporary files; it then exits 0.
//
// The world runs in a child process of its own process group. Its stdout and stderr are this
// launcher's stderr itself, not pipes through it, so its tools (initdb, psql, pg_ctl) never write
// to stdout, which carries the ready line alone, and never lose their output when the launcher
// dies. A signal reaches only this launcher, which asks the child to stop over IPC, so the child
// tears down in order instead of being interrupted mid-step. A launcher killed outright (SIGKILL)
// closes the IPC channel, and the child still stops the world.

import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runMedia, validateMediaAssets } from "../apps/media-factory/runner.mjs";
import { modelGatewayCredentials, readLocalEnvironment } from "../infra/local-environment.ts";
import { factorySettings, localFactory } from "../infra/media-factory.ts";
import { handRecord } from "../packages/world-toolchain/src/hand-record.mjs";
import { resolveMediaFactory } from "../packages/world-toolchain/src/media-factory.mjs";
import { sceneAssets, sceneInputs } from "../packages/world-toolchain/src/shipped-scenes.mjs";

const standalone = typeof CLOCKGROVE_STANDALONE !== "undefined" && CLOCKGROVE_STANDALONE;
const CHILD = "CLOCKGROVE_DEV_WORLD_CHILD";
const root = fileURLToPath(new URL("../", import.meta.url));
/** `SAFETY_RULES` in packages/application/src/safety-rules.ts. */
const SAFETY_RULE_NAMES = ["adults-only-free-text-chat"];
const usage = `Usage: ${standalone ? "clockgrove world dev (--pack <pack-directory> | --example reference|fixture)" : "pnpm dev:world [--pack <pack-directory> | --example reference|fixture]"} [--ephemeral] [--seed <text>] [--port <port>] [--hours <hours>] [--spend-cap <dollars>]
                     [--scenario <name>] [--client-origin <origin>]... [--safety-rule <name>]...
                     [--grant-player-move-object] [--referee-script <file>] [--environment <name>] [--media-file <file>] [--record <file>]
                     [--requests-per-minute <count>] [--address-requests-per-minute <count>]

       ${standalone ? "clockgrove world" : "pnpm dev:world"} clear-private (--pack <pack-directory> | --example reference|fixture)
                     [--seed <text>] [--scenario <name>] [--grant-player-move-object]
              Clear all private worlds in a stopped save and invalidate their guest tokens and passes.

  --pack      a world pack directory${standalone ? "" : " (default: worlds/fixture/reference, the fixture world)"}
  --example   reference runs the reference fixture world (the yard, fixture.keeper); fixture runs
              the non-reference Fixture World (clockgrove.test-world, the beacon hall)
  --ephemeral start fresh and discard this run on exit, leaving any save untouched
  --seed      reseeds the pack's random streams; the same pack and seed start the same world
  --port      the loopback port the world listens on (default 8787; 0 picks a free one)
  --hours     how long the server and its credentials last (default 4)
  --spend-cap required with the selected model key (default VERCEL_AI_GATEWAY_API_KEY), in dollars (up to six decimal places)
  --environment read local play settings from deploy/environments/<name>.json in the pack
  --media-file
              read local media settings (look, base64 files, optional paid) from JSON instead of WORLD_MEDIA
  --referee-script
              referee rulings keyed by exact attempt text in a JSON file; no key needed;
              a list of rulings answers repeats of that text in order, its last repeating
  --record    keeps every guest's play_* calls in this file, without their tokens, so that a win
              can be kept with \`world playtest save\`; it replaces the file
  --scenario  brings the world into the pack's named state (<pack>/local-scenarios/<name>.json)
              through ordinary protocol requests before it is ready
  --client-origin
              a browser page's exact origin (http://localhost:5173) whose scripts may read the
              world's answers (CORS); repeat it for more. A native client needs none.
  --grant-player-move-object
              let the local player settle movable objects in all spaces for this run
  --requests-per-minute
              how many requests each caller may make a minute (default 60, as a new hosted world;
              at most 10000)
  --address-requests-per-minute
              anonymous requests per address per minute (defaults to the caller limit);
              raise it for many players starting or joining from this machine
  --safety-rule
              a safety rule the world enables (${SAFETY_RULE_NAMES.join(", ")}); repeat it for
              more. A request it covers is refused unless the token carries the claim it needs.

Set WORLD_MEDIA to {} for drawings or supply the JSON settings in docs/protocols/settings.md.
Set PLAYER_MEDIA to the JSON check settings to accept player files.

Prints one JSON line on stdout once the world accepts connections. Ctrl-C, SIGTERM or closing the
terminal stops it. Restart with the same options to resume from saveDirectory.
`;

if (process.env[CHILD] !== undefined) await child(JSON.parse(process.env[CHILD]));
else await launch();

async function launch() {
  let options;
  let refereeScript;
  let playerMedia;
  let mediaFactory;
  let executable;
  let paintings;
  try {
    const clearing = process.argv[2] === "clear-private";
    const { values } = parseArgs({
      args: process.argv.slice(clearing ? 3 : 2),
      options: {
        environment: { type: "string" },
        pack: { type: "string" },
        example: { type: "string" },
        ephemeral: { type: "boolean" },
        seed: { type: "string" },
        port: { type: "string" },
        hours: { type: "string" },
        "spend-cap": { type: "string" },
        "media-file": { type: "string" },
        "referee-script": { type: "string" },
        record: { type: "string" },
        scenario: { type: "string" },
        "client-origin": { type: "string", multiple: true },
        "grant-player-move-object": { type: "boolean" },
        "requests-per-minute": { type: "string" },
        "address-requests-per-minute": { type: "string" },
        "safety-rule": { type: "string", multiple: true },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      process.stdout.write(usage);
      process.exit(0);
    }
    if (values.example !== undefined) {
      if (values.pack !== undefined) throw new Error("Choose either --pack or --example");
      if (!["reference", "fixture"].includes(values.example))
        throw new Error("--example must be reference or fixture");
    } else if (standalone && !values.pack) {
      throw new Error("--pack or --example (reference or fixture) is required");
    }
    const examples = standalone
      ? { reference: "../examples/reference", fixture: "../examples/fixture" }
      : { reference: "worlds/fixture/reference", fixture: "worlds/fixture" };
    const example = examples[values.example ?? "reference"];
    const pack = path.resolve(values.pack ?? path.join(root, example));
    if (!existsSync(path.join(pack, "manifest.json")) || !statSync(pack).isDirectory())
      throw new Error(`Not a world pack (no manifest.json): ${pack}`);
    if (clearing) {
      const selectors = ["pack", "example", "seed", "scenario", "grant-player-move-object"];
      if (!values.pack && !values.example)
        throw new Error("Select a save with --pack or --example");
      for (const option of Object.keys(values))
        if (!selectors.includes(option)) throw new Error(`Cannot clear a save with --${option}`);
      if (!standalone) await import("../packages/simulator/cli/typescript-hooks.mjs");
      const { clearPrivate } = await import("../apps/runtime/local/clear-private.ts");
      await clearPrivate(pack, {
        seed: values.seed,
        scenario: values.scenario,
        grantPlayerMoveObject: values["grant-player-move-object"],
      });
      return;
    }
    if (values["referee-script"] !== undefined) {
      const { z } = await import("zod");
      const grade = z.literal([1, 2, 3]);
      const id = z.string().min(1);
      const ruling = z.union([
        z.strictObject({ kind: z.literal("none") }),
        z.strictObject({ kind: z.literal("found"), thing: id }),
        z.strictObject({ kind: z.literal("mark"), grade }),
        z.strictObject({ kind: z.literal("mark"), grade, toolId: id, targetId: id }),
        z.strictObject({
          refused: z.enum(["referee-off", "referee-budget", "referee-unavailable"]),
        }),
      ]);
      const json = await readFile(values["referee-script"], "utf8");
      refereeScript = z
        .record(z.string(), z.union([ruling, z.array(ruling).min(1)]))
        .parse(JSON.parse(json));
    }
    const {
      mediaFactory: factory,
      playerMedia: checks,
      ...play
    } = values.environment === undefined
      ? {}
      : await readLocalEnvironment(pack, values.environment, factorySettings);
    const { maxInstances: _instances, ...settings } = factory ?? {};
    const mediaFile = values["media-file"];
    const media =
      mediaFile === undefined
        ? factory
          ? JSON.stringify(settings)
          : process.env.WORLD_MEDIA
        : await readFile(mediaFile, "utf8");
    if (mediaFile !== undefined && !media) throw new Error("--media-file is empty");
    if (media && !standalone) await import("../packages/simulator/cli/typescript-hooks.mjs");
    mediaFactory = await localFactory(
      media,
      process.env.VERCEL_AI_GATEWAY_API_KEY,
      standalone
        ? async (assets) => {
            executable = await resolveMediaFactory(path.join(root, "../package.json"));
            await validateMediaAssets(assets, executable);
          }
        : undefined,
    );
    delete process.env.WORLD_MEDIA;
    if (checks) {
      const { rekognitionRegion, ...settings } = checks;
      playerMedia = { settings, rekognitionRegion };
    } else if (process.env.PLAYER_MEDIA)
      playerMedia = { settings: JSON.parse(process.env.PLAYER_MEDIA) };
    const cap = values["spend-cap"];
    const credential = modelGatewayCredentials[play.modelGateway ?? "vercel"];
    if (process.env[credential]?.trim() && cap === undefined)
      throw new Error(credential + " requires --spend-cap <dollars>");
    if (
      (mediaFactory?.paid || playerMedia) &&
      process.env.VERCEL_AI_GATEWAY_API_KEY?.trim() &&
      cap === undefined
    )
      throw new Error("VERCEL_AI_GATEWAY_API_KEY requires --spend-cap <dollars>");
    let spendCapMicrousd;
    if (cap !== undefined) {
      const [whole, fraction = ""] = cap.split(".");
      spendCapMicrousd = Number(whole + fraction.padEnd(6, "0"));
      if (
        !/^(?:[0-9]+|[0-9]*\.[0-9]{1,6})$/u.test(cap) ||
        !Number.isSafeInteger(spendCapMicrousd) ||
        spendCapMicrousd <= 0
      )
        throw new Error("--spend-cap must be positive dollars with up to six decimal places");
    }
    const port = Number(values.port ?? 8787);
    if (values.port === "" || !Number.isInteger(port) || port < 0 || port > 65_535)
      throw new Error(`--port must be a port number, not "${values.port}"`);
    const hours = Number(values.hours ?? 4);
    // 596 h keeps the bound and its 5 minute teardown margin under Node's longest timer (2^31-1 ms).
    if (!(hours > 0 && hours <= 596))
      throw new Error(
        `--hours must be a number of hours above 0 and at most 596, not "${values.hours}"`,
      );
    const requestLimit = (option) => {
      if (values[option] === undefined) return undefined;
      const count = Number(values[option]);
      if (!Number.isInteger(count) || count < 1 || count > 10_000)
        throw new Error(`--${option} must be a whole number from 1 to 10000`);
      return count;
    };
    const requestsPerMinute = requestLimit("requests-per-minute");
    const addressRequestsPerMinute = requestLimit("address-requests-per-minute");
    if (values.seed === "") throw new Error("--seed must not be empty");
    if (values.scenario !== undefined) {
      const scenarios = path.join(pack, "local-scenarios");
      if (
        !/^[a-z0-9][a-z0-9-]*$/.test(values.scenario) ||
        !existsSync(path.join(scenarios, `${values.scenario}.json`))
      ) {
        const available = existsSync(scenarios)
          ? readdirSync(scenarios)
              .filter((name) => name.endsWith(".json"))
              .map((name) => name.slice(0, -".json".length))
              .sort()
          : [];
        throw new Error(
          `No scenario "${values.scenario}" in ${pack}; available: ${available.join(", ") || "none"}`,
        );
      }
    }
    const clientOrigins = values["client-origin"] ?? [];
    for (const origin of clientOrigins)
      if (!URL.canParse(origin) || new URL(origin).origin !== origin)
        throw new Error(
          `--client-origin must be an exact origin such as http://localhost:5173, not "${origin}"`,
        );
    const safetyRules = [...new Set(values["safety-rule"] ?? [])];
    for (const rule of safetyRules)
      if (!SAFETY_RULE_NAMES.includes(rule))
        throw new Error(
          `--safety-rule must be one of ${SAFETY_RULE_NAMES.join(", ")}, not "${rule}"`,
        );
    if (process.env.CLOCKGROVE_PLAYTEST !== "1") {
      // The CLI writes to the project root even with a separate --pack directory.
      const directory =
        values.pack &&
        !existsSync(path.join(pack, "picture/scenes")) &&
        existsSync("picture/scenes")
          ? process.cwd()
          : pack;
      const inputs = await sceneInputs(directory, mediaFactory, false, !!mediaFactory);
      if (inputs) paintings = await sceneAssets(inputs);
    }
    if (standalone && !executable && (mediaFactory || playerMedia))
      executable = await resolveMediaFactory(path.join(root, "../package.json"));
    options = {
      ...(values.environment !== undefined && { play }),
      storage: values.ephemeral ? "ephemeral" : "saved",
      // A playtest owns its cluster. Let successive guest operations reuse reset
      // sessions on its socket bridge without sharing a database across runs.
      reuseSessions: values.ephemeral && process.env.CLOCKGROVE_PLAYTEST === "1",
      pack,
      spendCapMicrousd,
      clientOrigins,
      safetyRules,
      requestsPerMinute,
      addressRequestsPerMinute,
      grantPlayerMoveObject: values["grant-player-move-object"],
      seed: values.seed,
      scenario: values.scenario,
      record: values.record && path.resolve(values.record),
      port,
      sessionMs: hours * 60 * 60_000,
    };
  } catch (error) {
    process.stderr.write(`${error.message}\n${usage}`);
    process.exit(2);
  }
  // A closed terminal fails writes; the world still stops and cleans up.
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => undefined);
  // NODE_DEBUG=child_process prints the spawn environment. Send the key only over IPC.
  const gatewayKey = process.env[modelGatewayCredentials[options.play?.modelGateway ?? "vercel"]];
  const mediaKey =
    mediaFactory?.paid || playerMedia ? process.env.VERCEL_AI_GATEWAY_API_KEY : undefined;
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.VERCEL_AI_GATEWAY_API_KEY;
  const {
    CLOCKGROVE_TEST_DATABASE_SERVER: _testServer,
    PLAYER_MEDIA: _files,
    ...environment
  } = process.env;
  const world = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
    cwd: root,
    detached: true,
    serialization: "advanced",
    stdio: ["ignore", 2, 2, "ipc"],
    // The world uses a cluster of its own, also when a test run with a shared
    // database server spawns this command: that run's server is for its own test files (issue 586).
    env: { ...environment, [CHILD]: JSON.stringify(options) },
  });
  world.send({
    gatewayKey,
    mediaKey,
    refereeScript,
    playerMedia,
    mediaFactory,
    executable,
    paintings,
  });
  const relay = (chunk) => process.stderr.writable && process.stderr.write(chunk);
  let stopping = false;
  world.on("message", (message) => {
    if (!stopping && process.stdout.writable) process.stdout.write(`${JSON.stringify(message)}\n`);
  });
  const stop = () => {
    if (stopping) return;
    relay("Stopping the world…\n");
    stopping = true;
    if (world.connected) world.send("stop");
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, stop);
  // Only journeys dedicate stdin to their lifetime. A CLI can start with stdin closed.
  if (process.env.CLOCKGROVE_TEST_STOP_ON_EOF === "1") {
    process.stdin.once("end", stop);
    process.stdin.once("error", stop);
    process.stdin.resume();
  }
  const [code, signal] = await new Promise((resolve) =>
    world.on("exit", (exitCode, exitSignal) => resolve([exitCode, exitSignal])),
  );
  process.exit(code ?? (signal === null ? 1 : 128));
}

async function child(options) {
  // A closed terminal fails writes; teardown goes on.
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => undefined);
  // The launcher owns the signals; this process stops when asked over IPC or when it goes away.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => undefined);
  let stopping = false;
  /** @type {Promise<void>} */
  const stop = new Promise((resolve) => {
    const settle = () => {
      stopping = true;
      resolve();
    };
    process.on("message", (message) => message === "stop" && settle());
    process.on("disconnect", settle);
  });
  const startup = await Promise.race([
    new Promise((resolve) => process.once("message", resolve)),
    stop,
  ]);
  if (stopping) return;
  if (!standalone) await import("../packages/simulator/cli/typescript-hooks.mjs");
  const { runLocalWorld } = await import("../apps/runtime/local/world.ts");
  const { record, ...world } = options;
  try {
    await runLocalWorld(
      {
        ...world,
        ...(record && { onGuestPlay: (pack) => handRecord(record, pack) }),
        onRuntimeLog: (line) => process.stderr.write(`${line}\n`),
        refereeScript: startup.refereeScript,
        mediaFactory: startup.mediaFactory,
        paintings: startup.paintings,
        ...(startup.executable && {
          mediaCommand: (job, frame, options) =>
            runMedia(job, frame, { ...options, executable: startup.executable }),
        }),
        ...(startup.playerMedia && {
          playerMedia: { ...startup.playerMedia, executable: startup.executable },
        }),
      },
      (ready) => !stopping && process.send?.(ready),
      stop,
      startup.gatewayKey,
      startup.mediaKey,
    );
  } catch (error) {
    process.stderr.write(
      `${error?.prerequisite === true ? error.message : (error.stack ?? error)}\n`,
    );
    process.exit(1);
  }
  process.exit(0);
}
