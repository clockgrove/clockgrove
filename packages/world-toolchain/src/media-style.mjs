import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { dirname, normalize, resolve, sep } from "node:path";

export const defaultPainter = "openai/gpt-image-2.6-sunburst";

/** @param {string | undefined} file */
export async function style(
  file,
  scenes = false,
  directory = ".",
  environment = process.env.WORLD_MEDIA,
) {
  const path =
    file ??
    ["picture/style.json", "picture/look.json", "style.json", "look.json"].find((p) =>
      existsSync(resolve(directory, p)),
    );
  const raw = scenes && !file && environment;
  if (!path && !raw) return {};
  const input = JSON.parse(raw || (await readFile(resolve(directory, String(path)), "utf8")));
  if (scenes && (raw || input.look || input.paid || input.files)) return input;
  if (!path) return {};
  // create-clockgrove also keeps an Assetgrove design brief at the root.
  if (!file && path === "look.json" && input.perspectiveDescription && !input.kind) return {};
  if (input.look) return { look: input.look, files: input.files, set: input.set };
  const root = await realpath(dirname(resolve(directory, path)));
  /** @type {Record<string,string>} */
  const files = {};
  for (const key of [...Object.values(input.pieces ?? {}), ...Object.values(input.sounds ?? {})]) {
    if (typeof key !== "string") throw new Error("Expected a relative asset path");
    const asset = await realpath(resolve(root, key));
    if (!asset.startsWith(root + sep)) throw new Error("Asset outside the look directory");
    files[normalize(key)] = await readFile(asset, "base64");
  }
  return { look: input, files };
}
