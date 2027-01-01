import { copyFile, cp } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { build } from "esbuild";
import { external } from "./media-factory-notices.mjs";

export async function bundleMedia(directory, stage) {
  const { metafile } = await build({
    absWorkingDir: directory,
    entryPoints: { command: "src/command.ts" },
    outdir: stage,
    entryNames: "[name]",
    outExtension: { ".js": ".mjs" },
    external,
    platform: "node",
    format: "esm",
    target: "node24",
    bundle: true,
    // A turn waits for a cold command. Keep upload and provider adapters off the draw path.
    splitting: true,
    minify: true,
    metafile: true,
    banner: {
      js: 'import { createRequire as mediaRequire } from "node:module"; const require = mediaRequire(import.meta.url);',
    },
  });
  // fontkit's Unicode tables are read relative to the bundled module.
  await copyFile(
    createRequire(import.meta.resolve("fontkit")).resolve("unicode-properties/data.trie"),
    path.join(stage, "data.trie"),
  );
  await cp(path.join(directory, "src/picture/fonts"), path.join(stage, "fonts"), {
    recursive: true,
  });
  return metafile;
}
