// test-tier: 1
// test-seconds: 23
// test-claim: An installed author previews the gallery and a text-only living pack with capped spending.
// test-reason: Install both release archives and exercise native drawing, mixing and upload checks through npx.
import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { installToolchain } from "./installed-runtime.js";
import { mediaRegistry } from "./media-registry.js";

it("previews Chart gallery and a text world with drawing, sound and capped painting", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "media-guide-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const root = resolve(import.meta.dirname, "../../..");
  const fixtures = join(root, "apps/media-factory/test/fixtures");
  const [registry] = await Promise.all([
    mediaRegistry(cwd),
    installToolchain(cwd),
    cp(join(root, "examples/world-packs/shared-lighthouse"), join(cwd, "pack"), {
      recursive: true,
    }),
    cp(join(fixtures, "pictures/ink/picture"), join(cwd, "picture"), { recursive: true }),
    cp(join(fixtures, "voice-memo.m4a"), join(cwd, "voice-memo.m4a")),
  ]);
  const look = join(cwd, "picture/look.json");
  await writeFile(look, (await readFile(look, "utf8")).replaceAll('"pieces/', '"./pieces/'));
  const installed = join(cwd, "node_modules/clockgrove");
  const guide = await readFile(join(installed, "README.md"), "utf8");
  function run(args: string[], key = "") {
    const command = [
      "npx",
      "clockgrove",
      "media",
      ...args.map((a) => (a.includes(" ") ? JSON.stringify(a) : a)),
    ].join(" ");
    if (!key) expect(guide.split("\n")).toContain(command);
    return promisify(execFile)("npx", ["clockgrove", "media", ...args], {
      cwd,
      env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, ...registry, AI_GATEWAY_API_KEY: key },
      encoding: "utf8",
    });
  }
  const zero = "Spent 0 micro-USD\n";
  const { calls } = JSON.parse(
    await readFile(join(root, "packages/create-clockgrove/test/fixtures/text-world.json"), "utf8"),
  );
  await writeFile(join(cwd, "draft.json"), JSON.stringify(calls[1].response));
  await promisify(execFile)(
    "npx",
    ["clockgrove", "pack", "from-text", "--brief", "draft.json", "--out", "text-pack"],
    { cwd, env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, ...registry } },
  );
  const textPack = ["--pack", "text-pack", "--out"];
  const draw = await run(["draw", "Brass roller", ...textPack, "roller.png"], "unused");
  expect(draw.stdout).toContain("You are in Brass roller");
  const sound = await run(["sound", "press.drum", ...textPack, "roller.mp3"], "unused");
  expect(sound.stdout).toContain("You are in Brass roller");
  expect((await readFile(join(cwd, "roller.mp3"))).subarray(0, 3).toString()).toBe("ID3");
  const paint = await run(
    ["paint", "Brass roller", ...textPack, "painted.png", "--limit-microusd", "1"],
    "unused",
  );
  expect(paint.stdout).toContain(zero + "Showing drawing instead: budget");
  expect(await readFile(join(cwd, "painted.png"))).toEqual(await readFile(join(cwd, "roller.png")));

  const place = "Chart gallery";
  const here = "You are in Chart gallery, in ambient light.";
  expect
    .soft(guide)
    .toContain(
      "](https://raw.githubusercontent.com/clockgrove/clockgrove/main/packages/world-toolchain/lighthouse.png)",
    );
  expect((await run(["draw", place, "--out", "gallery.png"])).stdout).toBe(
    here +
      " Ways out: south, up. Here: nothing you can see. You carry: nothing. With you: no one. Chart gallery: It is day. The light is bright. Chart gallery: The sky is open overhead.\nSaved gallery.png\n",
  );
  const picture = await readFile(join(cwd, "gallery.png"));
  expect(picture.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  expect(picture).toEqual(await readFile(join(installed, "lighthouse.png")));
  expect((await run(["sound", place])).stdout).toBe(here + "\nSaved sound.mp3\n");
  const audio = await readFile(join(cwd, "sound.mp3"));
  expect(audio.subarray(0, 3).toString()).toBe("ID3");
  expect(audio.length).toBeGreaterThan(100000);
  expect((await run(["check", "gallery.png"])).stdout).toBe(
    zero + "Photos can't be accepted right now, so nothing was kept.\n",
  );
  expect((await run(["check", "voice-memo.m4a"])).stdout).toBe(
    zero + "This world has used up its budget for files, so nothing was kept.\n",
  );
  // A real recording reaches cleaning and the transcription reservation.
  expect((await run(["check", "voice-memo.m4a", "--limit-microusd", "1"], "unused")).stdout).toBe(
    zero + "This world has used up its budget for files, so nothing was kept.\n",
  );
  await expect(
    run(["paint", place, "--out", "gallery.png", "--limit-microusd", "1"], "unused"),
  ).rejects.toMatchObject({
    stderr: expect.stringContaining("Choose a fresh --out path. Spent 0 micro-USD."),
  });
  for (const [action, subject, limit] of [
    ["paint", place, "360000"],
    ["line", "Welcome home.", "35000"],
  ] as const) {
    const args = [action, subject];
    await expect(run([...args, "--limit-microusd", limit])).rejects.toMatchObject({
      stderr: expect.stringContaining("Provide AI_GATEWAY_API_KEY. Spent 0 micro-USD."),
    });
    await expect(run(args, "unused")).rejects.toMatchObject({
      stderr: expect.stringContaining(
        "Provide --limit-microusd (whole millionths of a US dollar). Spent 0 micro-USD.",
      ),
    });
    // The factory cannot reserve even one call. No provider or simulated response.
    const capped = run([...args, "--limit-microusd", "1"], "unused");
    if (action === "paint") {
      expect((await capped).stdout).toContain(zero + "Showing drawing instead: budget");
      expect(await readFile(join(cwd, "paint.png"))).toEqual(picture);
    } else
      await expect(capped).rejects.toMatchObject({
        stdout: zero,
        stderr: expect.stringContaining("clockgrove media: budget"),
      });
  }

  // The runner strips preload options, so install the recorded response before loading the factory.
  const { clockgroveRevision, clockgroveMediaVersion } = JSON.parse(
    await readFile(join(installed, "package.json"), "utf8"),
  );
  const factory = join(
    cwd,
    "clockgrove/media",
    clockgroveRevision,
    clockgroveMediaVersion,
    "node_modules/@clockgrove/media-factory",
  );
  const executable = join(factory, "clockgrove-media.mjs");
  await rename(executable, join(factory, "original.mjs"));
  await writeFile(
    executable,
    `globalThis.fetch = async () => Response.json({
      error: {
        message: "AI Gateway requires a positive credit balance for all requests (including BYOK requests). …",
        type: "insufficient_funds"
      }
    }, { status: 402 });
    await import("./original.mjs");`,
  );
  const refused = await run(
    ["paint", place, "--out", "refused.png", "--limit-microusd", "360000"],
    "unused",
  );
  expect(refused.stderr).toBe(
    "Vercel AI Gateway has no credit. Add credit to resume making media.\n",
  );
  expect(refused.stdout).toContain(zero + "Showing drawing instead:");
  expect(await readFile(join(cwd, "refused.png"))).toEqual(picture);
});
