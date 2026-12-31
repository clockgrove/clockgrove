// test-tier: 1
// test-seconds: 29
// test-claim: Packed world dev checks shared and private uploads with its pinned command and diagnoses a broken install.
// test-reason: Starts the installed CLI, PostgreSQL and workerd.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it, onTestFinished } from "vitest";
import { installRuntime } from "./installed-runtime.js";

const name = "@clockgrove/media-factory";
// Only the paid check is a stand-in. Require both the verb and the bytes after the policy line.
const checker = `
import { buffer } from "node:stream/consumers";
const frame = await buffer(process.stdin);
const end = frame.indexOf(10);
const {kind, keep} = JSON.parse(frame.subarray(0, end));
if (process.argv[2] !== "check" || keep !== "file" || frame.subarray(end+1).toString() !== "sample " + kind) process.exit(1);
const type = kind === "photo" ? "image/jpeg" : "audio/mp4";
console.log(JSON.stringify({status:"passed", words:"A bell.", type, spentMicrousd:1}));
process.stdout.write(frame.subarray(end+1));
`;

it("checks photos and recordings with the installed release in shared and private play", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "player-files-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const options = await installRuntime(cwd);
  const json = async (file: string) => JSON.parse(await readFile(file, "utf8"));
  const cli = await json(join(cwd, "node_modules/clockgrove/package.json"));
  const factory = join(cwd, "node_modules", name);
  await mkdir(factory, { recursive: true });
  const pack = join(cwd, "pack");
  await cp(resolve(import.meta.dirname, "../../../examples/world-packs/shared-lighthouse"), pack, {
    recursive: true,
  });
  const manifest = await json(join(pack, "manifest.json"));
  const visitors = manifest.policies.find(
    (p: { path: string }) => p.path === "policies/visitors.json",
  );
  const path = join(pack, "resources", visitors.path);
  const policy = JSON.stringify({
    ...(await json(path)),
    bringing: {
      level: "full",
      photograph: { becomes: "a print", needsLight: false, perVisitor: 2, worldTotal: 4 },
      recording: { becomes: "a tape", needsPlayer: false, perVisitor: 2, worldTotal: 4 },
    },
  });
  visitors.sha256 = createHash("sha256").update(policy).digest("hex");
  await writeFile(path, policy);
  await writeFile(join(pack, "manifest.json"), JSON.stringify(manifest));

  const env = {
    ...options.env,
    PATH: execFileSync("pg_config", ["--bindir"], options).trim() + ":" + process.env.PATH,
    VERCEL_AI_GATEWAY_API_KEY: "",
    PLAYER_MEDIA: JSON.stringify({
      providers: { judge: { model: "recorded", input: 1, output: 2 } },
      limitMicrousd: 10,
      allowanceMicrousd: 1000,
    }),
  };
  async function start(worldMedia?: string) {
    const world = spawn(
      process.execPath,
      [
        "node_modules/.bin/clockgrove",
        "world",
        "dev",
        "--pack",
        pack,
        "--port",
        "0",
        "--ephemeral",
      ],
      {
        ...options,
        env: { ...env, WORLD_MEDIA: worldMedia },
      },
    );
    const closed = once(world, "close");
    let logs = "";
    world.stderr.on("data", (chunk) => {
      logs += chunk;
    });
    const client = new Client({ name: "installed-player-media", version: "1.0.0" });
    try {
      const { value } = await createInterface({ input: world.stdout })
        [Symbol.asyncIterator]()
        .next();
      if (!value) {
        expect((await closed)[0], logs).toBe(2);
        return logs;
      }
      if (worldMedia === undefined) throw new Error("Started without a check command");
      const { origin, scope, player } = JSON.parse(value);
      async function post(route: string, body: object | string, token?: string) {
        const response = await fetch(origin + route, {
          method: "POST",
          headers: token ? { authorization: "Bearer " + token } : {},
          body: typeof body === "string" ? body : JSON.stringify(body),
        });
        const text = await response.text();
        expect(response.status, text).toBe(200);
        return JSON.parse(text);
      }
      await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", origin)));
      const started = await client.callTool({ name: "play_start", arguments: {} });
      const first = started.content[0];
      if (first?.type !== "text") throw new Error("Expected private world entry");
      const { token, world: own } = JSON.parse(first.text);
      expect(own.worldId).not.toBe(scope.worldId);
      const base = "/v1/runtime/media/";
      for (const [credential, fields] of [
        [player.credential, scope],
        [token, { ...scope, ...own }],
      ] as const) {
        const { notice } = await post(base + "status", { version: 1, ...fields }, credential);
        await post(base + "consent", { version: 1, ...fields, agree: notice.version }, credential);
        for (const kind of ["photo", "sound"]) {
          const query = new URLSearchParams({ version: "1", ...fields, kind });
          const result = await post(base + "send?" + query, "sample " + kind, credential);
          expect(result).toMatchObject({
            upload: { kind, state: "passed", item: expect.any(String) },
            words: "A bell.",
            kept: "file",
          });
        }
      }
      return "";
    } finally {
      world.kill();
      await client.close();
      await closed;
    }
  }
  const repair = "npm install --save-dev --save-exact " + name + "@" + cli.clockgroveMediaVersion;
  expect(await start()).toContain(repair);
  await writeFile(
    join(factory, "package.json"),
    JSON.stringify({
      name,
      version: cli.clockgroveMediaVersion,
      clockgroveRevision: cli.clockgroveRevision,
    }),
  );
  expect(await start()).toContain(repair);
  await writeFile(join(factory, "clockgrove-media.mjs"), checker);
  for (const setting of ["", "{}"]) expect(await start(setting)).toBe("");
});
