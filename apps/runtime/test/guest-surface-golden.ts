import { readdir, readFile } from "node:fs/promises";

const GOLDEN = new URL("goldens/guest-mcp-surface/", import.meta.url);

type Surface = Record<"current" | "legacy", Record<string, unknown> & { "tools/list": Listed }>;
type Listed = Record<string, unknown> & { tools: unknown[] };

/**
 * What a guest's client is told on both protocol versions, key order included. `surface.json` names
 * each tool in the order it is listed; `tools/<name>.json` holds what is said of it, so changes to
 * two tools meet in no file. A recorded tool that no version lists is refused.
 */
export async function guestSurfaceGolden(): Promise<Surface> {
  const read = async (name: string) => JSON.parse(await readFile(new URL(name, GOLDEN), "utf8"));
  const surface = (await read("surface.json")) as Surface;
  const unlisted = new Set(await readdir(new URL("tools/", GOLDEN)));
  for (const version of [surface.current, surface.legacy]) {
    const list = version["tools/list"];
    list.tools = await Promise.all(
      list.tools.map((name) => {
        unlisted.delete(`${name}.json`);
        return read(`tools/${name}.json`);
      }),
    );
  }
  if (unlisted.size > 0) throw new Error(`recorded but not listed: ${[...unlisted].join(", ")}`);
  return surface;
}
