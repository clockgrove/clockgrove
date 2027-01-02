import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { copyWrangler } from "../../packages/world-toolchain/test/installed-runtime.ts";

assert.equal(process.versions.node.split(".")[0], "24");
const root = resolve(import.meta.dirname, "../..");
execFileSync(
  process.execPath,
  ["node_modules/vitest/vitest.mjs", "run", "--config", "vitest.config.ts"],
  {
    cwd: join(root, "packages/client"),
    stdio: "inherit",
  },
);

const scratch = await mkdtemp(join(tmpdir(), "node24-"));
try {
  assert.ok(!(await realpath(scratch)).startsWith((await realpath(root)) + sep));
  const pack = (name, ...args) =>
    execFileSync(
      process.execPath,
      [join(root, "packages", name, "release/pack.mjs"), scratch, ...args],
      {
        encoding: "utf8",
      },
    ).trim();
  const toolchain = pack("world-toolchain");
  const starter = pack("create-clockgrove", toolchain);
  const cwd = join(scratch, "consumer");
  await mkdir(cwd);
  const postgres = execFileSync("pg_config", ["--bindir"], { encoding: "utf8" }).trim();
  const env = {
    ...process.env,
    NODE_PATH: "",
    PATH: postgres + delimiter + process.env.PATH,
    TMPDIR: scratch,
    XDG_STATE_HOME: scratch,
    VERCEL_AI_GATEWAY_API_KEY: "",
    npm_config_offline: "true",
    npm_config_cache: join(scratch, "cache"),
  };
  execFileSync(
    "npm",
    ["install", "--ignore-scripts", "--no-audit", "--no-fund", toolchain, starter],
    {
      cwd,
      env,
      stdio: "inherit",
    },
  );
  await copyWrangler(cwd);
  const bin = join(cwd, "node_modules/.bin");
  execFileSync(
    join(bin, "create-clockgrove"),
    [
      "--brief",
      join(root, "packages/create-clockgrove/plugin/skills/make-a-world/references/brief.yaml"),
      "--dir",
      "world",
      "--author",
      "CI",
    ],
    { cwd, env, stdio: "inherit" },
  );
  const cli = join(bin, "clockgrove");
  const world = join(cwd, "world");
  const checked = execFileSync(
    cli,
    ["world", "check", "--brief", "world-brief.yaml", "--pack", "pack", "--out", "checked.json"],
    { cwd: world, env, encoding: "utf8" },
  );
  assert.equal(JSON.parse(checked).status, "ok");
  // Match the installed-runtime journey's deadline. The ready line carries private credentials.
  /** Starts `world dev` through `command`, waits for its ready line, stops it with `stop`. */
  const play = async (command, args, stop) => {
    const child = spawn(command, [...args, cli, "world", "dev", "--pack", "pack", "--port", "0"], {
      cwd: world,
      env,
      stdio: ["ignore", "pipe", "inherit"],
    });
    const exited = once(child, "close");
    const deadline = setTimeout(() => stop(child), 30_000);
    try {
      const lines = createInterface({ input: child.stdout });
      const { value } = await lines[Symbol.asyncIterator]().next();
      assert.ok(value, "World exited before ready");
      assert.equal(JSON.parse(value).event, "clockgrove.world.ready");
    } finally {
      clearTimeout(deadline);
      stop(child);
      await exited;
    }
    assert.equal(child.exitCode, 0);
  };
  await play(process.execPath, [], (child) => child.kill("SIGTERM"));
  // A third party's sandbox, container or CI job (issue 1696): a non-root user, no writable
  // /var/run/postgresql, and a seccomp filter that refuses every AF_UNIX socket, as Pendulum's
  // worker sandbox does. systemd's RestrictAddressFamilies is that filter; socketpair(), which
  // Node's IPC uses, stays allowed there as in those sandboxes.
  if (process.env.GITHUB_ACTIONS === "true") {
    assert.notEqual(process.getuid(), 0);
    await assert.rejects(access("/var/run/postgresql", constants.W_OK));
    const unit = `clockgrove-world-dev-${process.pid}`;
    const sandbox = (name) => [
      "systemd-run",
      "--quiet",
      "--pipe",
      "--wait",
      "--collect",
      `--unit=${name}`,
      `--uid=${process.getuid()}`,
      `--gid=${process.getgid()}`,
      `--working-directory=${world}`,
      "--property=RestrictAddressFamilies=AF_INET AF_INET6 AF_NETLINK",
      ...["PATH", "HOME", "TMPDIR", "XDG_STATE_HOME", "VERCEL_AI_GATEWAY_API_KEY"].map(
        (name) => `--setenv=${name}=${env[name] ?? ""}`,
      ),
    ];
    // The filter holds: Node cannot listen on an abstract Unix socket inside it.
    const refused = execFileSync(
      "sudo",
      [
        ...sandbox(`${unit}-probe`),
        "--",
        process.execPath,
        "-e",
        `require("node:net").createServer().on("error", (e) => console.log(e.code)).on("listening", () => process.exit(3)).listen({ path: "\\0clockgrove-probe" })`,
      ],
      { cwd: world, encoding: "utf8" },
    ).trim();
    assert.ok(refused.length > 0, "the sandbox allowed an AF_UNIX socket");
    // The launcher is the unit's main process; it stops the world and exits 0. Once it has
    // exited the unit is gone and a second kill only fails.
    await play("sudo", [...sandbox(unit), "--"], () =>
      spawnSync("sudo", ["systemctl", "kill", "--kill-whom=main", "--signal=SIGTERM", unit], {
        stdio: "ignore",
      }),
    );
  }
  console.log("Node 24 installed world checked, started and stopped.");
} finally {
  await rm(scratch, { recursive: true, force: true });
}
