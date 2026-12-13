import { copyFile, cp, mkdir } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";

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
  await mkdir(path.join(out, "pack"), { recursive: true });
  for (const name of ["map.json", "presentation.json"])
    await cp(path.join(pack, name), path.join(out, "pack", name));
  await copyFile(option("--artifact"), path.join(out, "pack/artifact.json"));
}
console.log(`Built ${out}`);
