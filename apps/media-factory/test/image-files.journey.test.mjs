// test-tier: 1
// test-seconds: 5
// test-claim: The files Docker is given for the image are enough to draw and to make sound
// test-reason: It stages the image context and starts the packaged command twice
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { imageDigest, stageMediaImage } from "../../../scripts/ci/media-image-context.mjs";
import { ambience, answer } from "./fixture.mjs";

const root = path.resolve(import.meta.dirname, "../../..");

it("draws and makes sound with only the files the image is built from", async () => {
  expect(await readFile(path.join(root, ".dockerignore"), "utf8")).toMatch(/^\*$/m);
  const image = await mkdtemp(path.join(tmpdir(), "media-image-"));
  try {
    await stageMediaImage(image);
    expect((await readdir(image)).sort()).toEqual(["Dockerfile", "runtime"]);
    const runtime = path.join(image, "runtime");
    expect((await readdir(runtime)).filter((name) => !name.endsWith(".mjs")).sort()).toEqual([
      "LICENSE",
      "NOTICE.md",
      "THIRD_PARTY_NOTICES.txt",
      "clockgrove-media",
      "data.trie",
      "fonts",
      "licenses",
      "node_modules",
      "package.json",
    ]);
    expect(await readdir(runtime)).toEqual(
      expect.arrayContaining(["container.mjs", "runner.mjs", "command.mjs"]),
    );
    for (const file of ["Literata.ttf", "Literata-OFL.txt"]) {
      expect(
        (await readFile(path.join(runtime, "fonts", file))).equals(
          await readFile(path.join(import.meta.dirname, "../src/picture/fonts", file)),
        ),
      ).toBe(true);
    }
    const before = await imageDigest(image);
    await writeFile(path.join(runtime, "runner.mjs"), "// changed", { flag: "a" });
    expect(await imageDigest(image)).not.toBe(before);
    const make = (job, body) => {
      const made = execFileSync(path.join(runtime, "clockgrove-media"), [job], {
        input: `${JSON.stringify(body)}\n`,
        maxBuffer: 32 * 1024 * 1024,
      });
      return JSON.parse(made.subarray(0, made.indexOf(10)));
    };
    expect(make("sound", ambience).silent).toBe(false);
    expect(make("draw", { answer, format: "png" })).toMatchObject({ type: "image/png" });
  } finally {
    await rm(image, { recursive: true, force: true });
  }
});
