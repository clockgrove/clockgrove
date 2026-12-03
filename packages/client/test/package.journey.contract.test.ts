import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";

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
