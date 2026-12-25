import { readdir, readFile } from "node:fs/promises";

const GOLDEN = new URL("goldens/guest-mcp-surface/", import.meta.url);

type Surface = Record<"current" | "legacy", Record<string, unknown> & { "tools/list": Listed }>;
type Listed = Record<string, unknown> & { tools: unknown[] };

/** One family's part of what is said of a tool: the acts it takes and what they need. */
interface Part {
  readonly order: number;
  readonly description: string;
  readonly kinds: readonly string[];
  readonly needed: Record<string, unknown>;
  readonly optional: Record<string, unknown>;
}

/** `recorded` with its families' parts: what they say after its colon, what they take before `ticket`. */
function withParts(recorded: any, parts: readonly Part[]) {
  const { token, kind, ticket } = recorded.inputSchema.properties;
  const [opening, ending] = recorded.description.split(":.");
  const properties = {
    token,
    kind: { ...kind, enum: parts.flatMap(({ kinds }) => kinds) },
    ...Object.assign({}, ...parts.map(({ needed }) => needed)),
  };
  for (const { optional } of parts) Object.assign(properties, optional);
  return {
    ...recorded,
    description: `${opening}:${parts.map(({ description }) => description).join("")}.${ending}`,
    inputSchema: { ...recorded.inputSchema, properties: { ...properties, ticket } },
  };
}

/**
 * What a guest's client is told on both protocol versions, key order included. `surface.json` names
 * each tool in the order it is listed; `tools/<name>.json` holds what is said of it, so changes to
 * two tools meet in no file. A tool whose acts are several families' has a directory beside it,
 * `tools/<name>/<family>.json`, for two changes to one tool. A recorded tool that no version lists
 * is refused.
 */
export async function guestSurfaceGolden(): Promise<Surface> {
  const read = async (name: string) => JSON.parse(await readFile(new URL(name, GOLDEN), "utf8"));
  const surface = (await read("surface.json")) as Surface;
  const unlisted = new Set(await readdir(new URL("tools/", GOLDEN)));
  const recorded = async (name: unknown) => {
    const tool = await read(`tools/${name}.json`);
    const families = await readdir(new URL(`tools/${name}/`, GOLDEN)).catch(() => []);
    if (families.length === 0) return tool;
    const parts: Part[] = await Promise.all(
      families.sort().map((family) => read(`tools/${name}/${family}`)),
    );
    return withParts(
      tool,
      parts.sort((a, b) => a.order - b.order),
    );
  };
  for (const version of [surface.current, surface.legacy]) {
    const list = version["tools/list"];
    for (const name of list.tools) {
      unlisted.delete(`${name}.json`);
      unlisted.delete(`${name}`);
    }
    list.tools = await Promise.all(list.tools.map(recorded));
  }
  if (unlisted.size > 0) throw new Error(`recorded but not listed: ${[...unlisted].join(", ")}`);
  return surface;
}
