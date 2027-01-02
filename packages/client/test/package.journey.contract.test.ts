import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import suite from "../conformance/scenarios.json" with { type: "json" };

// The release workflow's own commands (docs/runbooks/release.md): pack the tarball, verify it
// (checksum, contents, an offline install and a consumer outside the workspace), then the
// release check against a stub registry.
const run = promisify(execFile);
const release = new URL("../release/", import.meta.url).pathname;
const node = (script: string, args: string[], env: Record<string, string> = {}) =>
  run(process.execPath, [join(release, script), ...args], { env: { ...process.env, ...env } }).then(
    ({ stdout }) => ({ code: 0, stdout, stderr: "" }),
    (error: { code: number; stdout: string; stderr: string }) => error,
  );

let work = "";
let tarball = "";
let published: string[] = [];
let server: Server;
let registry = "";

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "client-release-"));
  server = createServer((request, response) => {
    const versions = Object.fromEntries(published.map((version) => [version, {}]));
    if (request.url !== "/@clockgrove%2fclient") response.writeHead(404).end();
    else response.writeHead(200).end(JSON.stringify({ versions }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  registry = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  const packed = await node("pack.mjs", [join(work, "out")]);
  if (packed.code !== 0) throw new Error(`pack.mjs failed:\n${packed.stdout}${packed.stderr}`);
  tarball = packed.stdout.trim().split("\n").at(-1) ?? "";
});
afterAll(async () => {
  server?.close();
  await rm(work, { recursive: true, force: true });
});

it("packs a tarball that installs and runs a client outside the workspace", async () => {
  const { version } = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  );
  expect(tarball).toBe(join(work, "out", `clockgrove-client-${version}.tgz`));
  const verified = await node("verify.mjs", [tarball]);
  expect([verified.code, verified.stderr]).toEqual([0, ""]);
  expect(verified.stdout).toContain('scene: ["resume","ready","0","beacon.hall"]');
  expect(verified.stdout).toContain('requests: ["/v1/runtime/say","/v1/runtime/runs/inspect"]');

  await writeFile(`${tarball}.sha256`, `${"0".repeat(64)}  clockgrove-client-${version}.tgz\n`);
  const tampered = await node("verify.mjs", [tarball]);
  expect([tampered.code, tampered.stderr.split("\n")[0]]).toEqual([
    1,
    expect.stringMatching(/^verify: checksum [0-9a-f]{64} does not match/u),
  ]);
});

it("runs the installed conformance suite, names a selected adapter failure and reads the golden protocol examples", async () => {
  const cwd = join(work, "consumer");
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  expect(relative(root, cwd)).toMatch(/^\.\.\//u);
  await mkdir(cwd);
  await run(
    "npm",
    [
      "install",
      "--offline",
      "--no-audit",
      "--no-fund",
      "--ignore-scripts",
      `--cache=${join(work, "npm-cache")}`,
      tarball,
    ],
    { cwd },
  );
  const cli = join(cwd, "node_modules/.bin/clockgrove-conformance");
  const adapter = fileURLToPath(new URL("../conformance/sdk-stdio.mjs", import.meta.url));
  const { stdout } = await run(cli, ["--", process.execPath, adapter], { cwd });
  expect(stdout.trim().split("\n")).toEqual([
    ...suite.scenarios.map(({ name }) => `pass ${name}`),
    `${suite.scenarios.length} passed, 0 failed`,
  ]);

  const args = [
    "--only",
    "say-round-trip",
    "--",
    process.execPath,
    "-e",
    "process.stdin.once('data', () => process.exit(7))",
  ];
  await expect(run(cli, args, { cwd })).rejects.toMatchObject({
    code: 1,
    stdout:
      "FAIL say-round-trip: step 1 (connect): adapter process exited (code 7)\n0 passed, 1 failed\n",
  });

  const names = ["snapshot.golden.json", "patch.golden.json"];
  const script = `
    import { readFileSync } from "node:fs";
    import { relative } from "node:path";
    import { fileURLToPath } from "node:url";
    const read = (name) => {
      const path = fileURLToPath(import.meta.resolve("@clockgrove/client/golden/realtime-projection/" + name));
      return { path: relative(process.cwd(), path), content: readFileSync(path, "utf8") };
    };
    console.log(JSON.stringify(${JSON.stringify(names)}.map(read)));`;
  const read = await run(process.execPath, ["--input-type=module", "-e", script], { cwd });
  const golden: { path: string; content: string }[] = JSON.parse(read.stdout);
  const fixtures = new URL("../../contracts/test/fixtures/realtime-projection/", import.meta.url);
  expect(golden).toEqual(
    await Promise.all(
      names.map(async (name) => ({
        path: `node_modules/@clockgrove/client/golden/realtime-projection/${name}`,
        content: await readFile(new URL(name, fixtures), "utf8"),
      })),
    ),
  );
  expect(golden.map(({ content }) => JSON.parse(content).type)).toEqual(["snapshot", "patch"]);
});

it("refuses a version already on the registry and any other package", async () => {
  const { version } = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  );
  const env = { CLOCKGROVE_NPM_REGISTRY: registry };
  published = ["0.0.1"];
  expect((await node("check.mjs", [tarball], env)).stdout).toBe(
    `@clockgrove/client@${version} may be published\n`,
  );
  published = ["0.0.1", version];
  expect(await node("check.mjs", [tarball], env)).toMatchObject({
    code: 1,
    stderr: `release refused: @clockgrove/client@${version} is already on ${registry}\n`,
  });

  const other = join(work, "contracts", "package");
  await mkdir(other, { recursive: true });
  await writeFile(
    join(other, "package.json"),
    '{"name":"@clockgrove/contracts","version":"9.9.9"}',
  );
  await run("tar", ["-czf", join(work, "contracts.tgz"), "-C", join(work, "contracts"), "package"]);
  expect(await node("check.mjs", [join(work, "contracts.tgz")], env)).toMatchObject({
    code: 1,
    stderr:
      "release refused: the tarball is @clockgrove/contracts; only @clockgrove/client is published\n",
  });
});
