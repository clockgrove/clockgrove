import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";

export async function copyPack(out, { pack, artifact }) {
  // The hooks let Node load the repository's TypeScript.
  await import("../../../packages/simulator/cli/typescript-hooks.mjs");
  const { publishedArtifact } = await import(
    "../../../packages/simulator/cli/published-artifact.ts"
  );
  const files = {};
  for (const name of ["map.json", "presentation.json"])
    files[name] = await readFile(path.join(pack, name));
  files["artifact.json"] = publishedArtifact(await readFile(artifact), files);
  await mkdir(path.join(out, "pack"), { recursive: true });
  for (const [name, bytes] of Object.entries(files))
    await writeFile(path.join(out, "pack", name), bytes);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const option = (name, fallback) => {
    const i = args.indexOf(name);
    return i < 0 ? fallback : args[i + 1];
  };
  const root = path.resolve(import.meta.dirname, "..");
  const out = path.resolve(option("--out", path.join(root, "dist")));
  await mkdir(out, { recursive: true });
  await build({
    entryPoints: [path.join(root, "src/main.ts")],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2024",
    outfile: path.join(out, "app.js"),
    define: { TEST_BUILD: String(args.includes("--test")) },
  });
  await copyFile(path.join(root, "index.html"), path.join(out, "index.html"));
  const pack = option("--pack");
  if (pack) {
    if (!option("--artifact"))
      throw new Error("--pack requires --artifact (built with clockgrove pack build)");
    await copyPack(out, { pack, artifact: option("--artifact") });
  }
  console.log(`Built ${out}`);
}
