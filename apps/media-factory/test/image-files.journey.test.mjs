// test-tier: 1
// test-seconds: 5
// test-claim: The files Docker is given for the image (.dockerignore) are enough to draw and to make sound
// test-reason: It copies the whole image context and starts the packaged command twice
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ambience, answer } from "./fixture.mjs";

const root = path.resolve(import.meta.dirname, "../../..");

it("draws and makes sound with only the files the image is built from", async () => {
  const given = (await readFile(path.join(root, ".dockerignore"), "utf8"))
    .split("\n")
    .filter((line) => line.startsWith("!"))
    .map((line) => line.slice(1));
  const image = await mkdtemp(path.join(tmpdir(), "media-image-"));
  try {
    for (const name of given)
      await cp(path.join(root, name), path.join(image, name), {
        recursive: true,
        filter: (file) => !file.includes("node_modules"),
      });
    // What the image installs is what this checkout installed.
    const packages = (await readdir(path.join(image, "packages"))).map(
      (name) => `packages/${name}`,
    );
    for (const folder of [".", "apps/media-factory", ...packages])
      await symlink(
        path.join(root, folder, "node_modules"),
        path.join(image, folder, "node_modules"),
      );
    const make = (job, body) => {
      const made = execFileSync(path.join(image, "apps/media-factory/clockgrove-media"), [job], {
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
