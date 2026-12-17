import { execFile } from "node:child_process";
import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { copyPack } from "./build.mjs";
import { fixturePair } from "./fixture.mjs";

export async function buildViews(output) {
  const side = path.join(output, "side-on");
  const overheadWeb = path.join(output, "web");
  const sideWeb = path.join(side, "web");
  await mkdir(sideWeb, { recursive: true });
  // The browser loads each view's pack at runtime, so the app bundle is identical.
  const [[overhead, sideOn]] = await Promise.all([
    fixturePair(output, side),
    promisify(execFile)(
      process.execPath,
      [path.join(import.meta.dirname, "build.mjs"), "--test", "--out", overheadWeb],
      { timeout: 30_000 },
    ),
  ]);
  await Promise.all([
    copyPack(overheadWeb, overhead),
    copyPack(sideWeb, sideOn),
    ...["app.js", "index.html"].map((name) =>
      copyFile(path.join(overheadWeb, name), path.join(sideWeb, name)),
    ),
  ]);
  return [overheadWeb, sideWeb];
}
