import { readdir, readFile } from "node:fs/promises";

const GOLDEN = new URL("goldens/guest-mcp-surface/", import.meta.url);

type Surface = Record<"current" | "legacy", Record<string, unknown> & { "tools/list": Listed }>;
type Listed = Record<string, unknown> & { tools: unknown[] };

type Fields = Record<string, unknown>;
/** One family's part of what is said of a tool: the acts it takes and what they need. */
type Part = {
  order: number;
  description: string;
  kinds: string[];
  needed: Fields;
  optional: Fields;
};

/** One family's part of `play_act`: the same acts as `play_act` takes them, each with its schema. */
type PlayedPart = { order: number; description: string; acts: Fields[] };

/** What `tool` says, with what each family says of its acts after the colon. */
const described = (tool: any, parts: readonly { description: string }[]): string =>
  parts.length
    ? tool.description.replace(
        ":.",
        () =>
          `:${parts
            .map(({ description }) => description)
            .join("")
            .replace(/^[,;] (?:or )?/u, " ")}.`,
      )
    : tool.description.replace("Change the world's commons:. ", "");

/** `play_act` with its families' acts, in place of the word `families` among its own. */
function withActs(tool: any, parts: readonly PlayedPart[], only?: readonly string[]) {
  const { action, ...properties } = tool.inputSchema.properties;
  const oneOf = action.oneOf.flatMap((act: any) => {
    if (act === "families") return parts.flatMap(({ acts }) => acts);
    const kind = act.properties.kind.const;
    if (
      only &&
      ["game-account", "game-writing", "amount-clash"].includes(kind) &&
      !only.includes(kind)
    )
      return [];
    return [act];
  });
  const { token, words, ...rest } = properties;
  return {
    ...tool,
    description: described(tool, parts),
    inputSchema: {
      ...tool.inputSchema,
      properties: { token, words, action: { ...action, oneOf }, ...rest },
    },
  };
}

/** `tool` with its families' parts: what they say after its colon, what they take before `ticket`. */
function withParts(tool: any, parts: readonly Part[]) {
  const { token, kind, ticket } = tool.inputSchema.properties;
  const taken = [...parts.map(({ needed }) => needed), ...parts.map(({ optional }) => optional)];
  const kinds = { ...kind, enum: parts.flatMap(({ kinds }) => kinds) };
  const properties = Object.assign({ token, kind: kinds }, ...taken, { ticket });
  return {
    ...tool,
    description: described(tool, parts),
    inputSchema: { ...tool.inputSchema, properties },
  };
}

/**
 * What a guest's client is told on both protocol versions, key order included. `surface.json` names
 * each tool in the order it is listed; `tools/<name>.json` holds what is said of it, so changes to
 * two tools meet in no file. A tool whose acts are several families' has a directory beside it,
 * `tools/<name>/<family>.json`, for two changes to one tool. A recorded tool that no version lists
 * is refused.
 */
export async function guestSurfaceGolden(only?: readonly string[]): Promise<Surface> {
  const read = async (name: string) => JSON.parse(await readFile(new URL(name, GOLDEN), "utf8"));
  const surface = (await read("surface.json")) as Surface;
  const held = await readdir(new URL("tools/", GOLDEN));
  const recorded = async (name: string) => {
    const tool = await read(`tools/${name}.json`);
    if (!held.includes(name)) return tool;
    const families = (await readdir(new URL(`tools/${name}/`, GOLDEN))).sort();
    const parts = await Promise.all(
      families
        .filter((file) => !only || only.includes(file.replace(".json", "")))
        .map((family) => read(`tools/${name}/${family}`)),
    );
    parts.sort((a, b) => a.order - b.order);
    return name === "play_act" ? withActs(tool, parts, only) : withParts(tool, parts);
  };
  const listed = new Set<string>();
  for (const version of [surface.current, surface.legacy]) {
    const list = version["tools/list"];
    for (const name of list.tools as string[]) listed.add(name).add(`${name}.json`);
    list.tools = await Promise.all((list.tools as string[]).map(recorded));
  }
  const unlisted = held.filter((name) => !listed.has(name));
  if (unlisted.length > 0) throw new Error(`recorded but not listed: ${unlisted.join(", ")}`);
  return surface;
}
