import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, runnerImport } from "vite";
import { neutralShell, readWorldShell } from "./src/shell-input.js";

// The composition root supplies a world-owned file; the platform never imports a world.
const shell = process.env.CLOCKGROVE_WORLD_SHELL
  ? readWorldShell(JSON.parse(readFileSync(process.env.CLOCKGROVE_WORLD_SHELL, "utf8")))
  : neutralShell;
// The world's presentation records, from which the client derives effects, lighting and materials;
// unset, the fixture's, as the assets below default to the fixture's reviewed output.
const { presentationVersion, presentations } = JSON.parse(
  readFileSync(
    process.env.CLOCKGROVE_WORLD_PRESENTATION ??
      fileURLToPath(new URL("../../worlds/fixture/reference/runtime.json", import.meta.url)),
    "utf8",
  ),
);
// Only the presentation reaches the bundle: a runtime.json's model and approver are the runtime's.
const presentation = { presentationVersion, presentations };
// The config bundle leaves package imports to Node, which cannot load the contracts' TypeScript
// source, so the decoder runs through Vite's module runner (a malformed record fails here).
const { module: look } = await runnerImport<typeof import("./src/scene-look.js")>(
  fileURLToPath(new URL("./src/scene-look.ts", import.meta.url)),
  { configFile: false, root: fileURLToPath(new URL(".", import.meta.url)) },
);
look.decodeWorldPresentations(presentation);
const assets = process.env.CLOCKGROVE_WORLD_ASSETS;
const publicDir =
  assets === undefined
    ? fileURLToPath(new URL("../../worlds/fixture/assets/reviewed", import.meta.url))
    : resolve(assets);
if (assets !== undefined && (!assets.trim() || !statSync(publicDir).isDirectory()))
  throw new Error(`CLOCKGROVE_WORLD_ASSETS must name a directory: ${assets}`);
// A running world's origin (the `origin` of `pnpm dev:world`'s ready line): the dev server forwards
// the runtime's routes and scene socket to it, so the shell and the world share one origin.
const world = process.env.CLOCKGROVE_WORLD_ORIGIN;

export default defineConfig({
  esbuild: { jsx: "automatic" },
  define: {
    __WORLD_SHELL__: JSON.stringify(shell),
    __WORLD_PRESENTATION__: JSON.stringify(presentation),
  },
  publicDir,
  ...(world === undefined ? {} : { server: { proxy: { "/v1": { target: world, ws: true } } } }),
  plugins: [
    {
      name: "explicit-content-decoders",
      enforce: "pre",
      transform(source, id) {
        const loader = id.match(
          /\/three\/examples\/jsm\/loaders\/(DRACOLoader|KTX2Loader)\.js$/u,
        )?.[1];
        if (!loader) return;
        // Three 0.187 defaults eagerly emit every decoder variant. Content always supplies pinned URLs,
        // so omit only those unused defaults, keeping decoder assets out of the neutral shell bundle.
        let count = 0;
        const code = source.replace(
          /new URL\( '\.\.\/libs\/(?:draco|basis)\/[^']+', import\.meta\.url \)\.toString\(\)/gu,
          () => {
            count += 1;
            return '""';
          },
        );
        if (count !== (loader === "DRACOLoader" ? 5 : 2))
          throw new Error(`Pinned ${loader} decoder defaults changed`);
        return { code, map: null };
      },
    },
    {
      name: "world-shell-title",
      transformIndexHtml: (html) =>
        html.replace(
          "<title>Clockgrove</title>",
          `<title>${shell.name.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</title>`,
        ),
    },
  ],
});
