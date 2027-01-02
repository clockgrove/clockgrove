// test-tier: 1
// test-seconds: 45
// test-claim: The installed author tour matches a first arrival, checks paintings, bills once and validates saved pairs.
// test-reason: Install both archives and replay through a local Worker and PostgreSQL.
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { PAINTING_RECIPE } from "../../contracts/src/painting.js";
import { readPackDirectory } from "../../simulator/cli/pack-source.js";
import { editVisitorPolicy, writePack } from "../../simulator/test/fixtures/winnability.js";
import { installRuntime } from "./installed-runtime.js";
import { mediaRegistry } from "./media-registry.js";

it("paints only missing living scenes and repaints one by place or key", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "scene-tour-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const pack = join(cwd, "pack");
  const [options, registry] = await Promise.all([
    installRuntime(cwd),
    mediaRegistry(cwd),
    cp(resolve(import.meta.dirname, "../../../examples/world-packs/shared-lighthouse"), pack, {
      recursive: true,
    }),
  ]);
  const postgres = execFileSync("pg_config", ["--bindir"], options).trim();
  const run = (limit: number, ...args: string[]) =>
    promisify(execFile)(
      process.execPath,
      [
        "node_modules/.bin/clockgrove",
        "media",
        "scenes",
        "--limit-microusd",
        String(limit),
        ...args,
      ],
      {
        ...options,
        env: {
          ...options.env,
          ...registry,
          PATH: postgres + ":" + process.env.PATH,
          AI_GATEWAY_API_KEY: crypto.randomUUID(),
          WORLD_MEDIA: "",
        },
      },
    );
  const goldens = join(pack, "playtest-goldens");
  await mkdir(goldens);
  await writeFile(
    join(goldens, "walk.json"),
    JSON.stringify({
      steps: [
        {
          player: 1,
          seated: 1,
          town: true,
          action: { kind: "go", exit: "north" },
          outcome: "playing",
          state: { place: "Chart gallery", carried: [], score: null },
        },
      ],
    }),
  );
  const { stdout } = await run(0);
  const gallery = stdout.match(/Chart gallery ([a-f0-9]{64}) limit/u)?.[1];
  expect(gallery).toBeDefined();
  expect(stdout).toContain("Recorded look " + gallery);
  expect(stdout).toContain(
    "Recorded look " + stdout.match(/Lighthouse hall ([a-f0-9]{64}) limit/u)?.[1],
  );
  expect(stdout).toContain("Spent 0 micro-USD");
  await rm(goldens, { recursive: true });
  expect((await run(1, "--repaint", "Chart gallery")).stdout).toContain(
    "Chart gallery " + gallery + " limit",
  );
  const { clockgroveRevision, clockgroveMediaVersion } = JSON.parse(
    await readFile(join(cwd, "node_modules/clockgrove/package.json"), "utf8"),
  );
  const factory = join(
    cwd,
    "clockgrove/media",
    clockgroveRevision,
    clockgroveMediaVersion,
    "node_modules/@clockgrove/media-factory",
  );
  const executable = join(factory, "clockgrove-media.mjs");
  await rename(executable, join(factory, "real.mjs"));
  // Only the remote gateway is offline. The real factory checks the board and compares the reader's literal gallery to each scene.
  const image = await readFile(join(cwd, "node_modules/clockgrove/lighthouse.png"));
  const answers = resolve(
    import.meta.dirname,
    "../../../apps/media-factory/test/fixtures/painting/answers.json",
  );
  const { readings } = JSON.parse(await readFile(answers, "utf8"));
  await writeFile(
    executable,
    `
 const board=${JSON.stringify(JSON.parse(readings.board))};
 const gallery={light:"daylight",pieces:[{kind:"place",words:"Chart gallery",states:["It is day. The light is bright."]},{kind:"way",words:"south"},{kind:"way",words:"up"}]};
 let n=0;
 globalThis.fetch=async()=> {
 const providerMetadata={gateway:{generationId:"gen_"+(++n),cost:"0.001"}};
 return Response.json(n===2?{images:["${image.toString("base64")}"],providerMetadata}:{content:[{type:"text",text:JSON.stringify(n===1?board:gallery)}],usage:{inputTokens:{total:1},outputTokens:{total:1}},finishReason:{unified:"stop"},providerMetadata});
 };
 await import("./real.mjs");
 `,
  );
  // Each board costs 1000. After two 3000 bills only the first two painters can reserve 300000.
  const result = await run(304000);
  expect(result.stdout).toContain("Chart gallery " + gallery + " saved");
  expect(result.stdout).toMatch(/Lighthouse hall [a-f0-9]{64} failed its check/u);
  expect(result.stdout).toMatch(/Lantern room [a-f0-9]{64} limit/u);
  expect(result.stdout).toContain("Spent 7000 micro-USD");
  const folder = join(cwd, "picture/scenes");
  expect((await readdir(folder)).sort()).toEqual([gallery + ".jpg", gallery + ".json"]);
  const file = join(folder, gallery + ".jpg");
  const saved = await readFile(file);
  expect(saved.subarray(0, 3).toString("hex")).toBe("ffd8ff");
  expect(saved.includes("trainedAlgorithmicMedia")).toBe(true);
  const metadata = JSON.parse(await readFile(join(folder, gallery + ".json"), "utf8"));
  expect(metadata).toMatchObject({
    type: "image/jpeg",
    scene: { place: "Chart gallery", ways: ["south", "up"], people: [], things: [] },
    sha256: createHash("sha256").update(saved).digest("hex"),
    spentMicrousd: 3000,
    reader: "google/gemini-3-flash",
    painter: "openai/gpt-image-2.6-sunburst",
    recipe: PAINTING_RECIPE,
  });
  expect((await run(0)).stdout).toContain(gallery + " already painted");
  for (const target of ["Chart gallery", gallery!])
    expect((await run(360000, "--repaint", target)).stdout).toContain(gallery + " saved");
  const source = await readPackDirectory(pack);
  await writePack(
    pack,
    await editVisitorPolicy(
      {
        manifest: JSON.parse(Buffer.from(source.manifest).toString()),
        resources: source.resources,
        dependencyArtifacts: [],
      },
      (policy) => ({
        ...policy,
        spaces: policy.spaces.map((space) =>
          space.id === "beacon.upper" ? { ...space, dark: true } : space,
        ),
      }),
    ),
  );
  const changed = await run(0);
  expect(changed.stdout).toContain("beacon.upper dark for a newcomer");
  expect(changed.stdout).toContain(gallery + " no longer in the pack's list");
  await cp(
    resolve(import.meta.dirname, "../../../apps/media-factory/test/fixtures/pictures/ink/picture"),
    join(cwd, "picture"),
    { recursive: true },
  );
  expect((await run(0)).stdout).toContain(gallery + " out of date");
  await writeFile(file, "damaged");
  await expect(run(0)).rejects.toMatchObject({
    stderr: expect.stringContaining(gallery + ": image digest mismatch"),
  });
});
