import type { ShownFile } from "./opened-file.js";
import { type Fields, message } from "./schema.js";
import type { SharedPlay } from "./shared-play.js";

type Block = ShownFile | { type: "text"; text: string };

const UNAVAILABLE: Block = {
  type: "text",
  text: "Pictures and sound are unavailable just now.",
};

/**
 * The picture and sound clip of where a player of a living world now is, as `turnMedia` asks for
 * them; none unless it does. The words of `result` stand whatever becomes of these, and a world that
 * could not be looked at is not looked at again for them.
 */
export async function visitorTurn(
  shared: SharedPlay,
  token: string,
  result: Fields,
  { turnMedia, presents }: { readonly turnMedia?: unknown; readonly presents?: unknown },
): Promise<Block[]> {
  if (turnMedia === undefined) return [];
  if (result.unobserved !== undefined) return [UNAVAILABLE];
  try {
    const response = await shared.send("runtime", "/v1/runtime/visitors/turn", token, {
      scope: { version: 1, ...(await shared.authorizedScope(token)) },
      turnMedia,
      presents,
    });
    const content = response.ok && message(await response.json())?.content;
    if (Array.isArray(content)) return content;
  } catch {}
  return [UNAVAILABLE];
}

/** Render only a successful game response, never tool arguments or a stored MCP attachment. */
export async function turnContent(
  shared: SharedPlay,
  gameId: string,
  token: string,
  presents: unknown,
  answer: Fields,
): Promise<Block[]> {
  if (answer.gameId !== gameId || typeof answer.guestId !== "string") return [];
  try {
    const response = await shared.send("games", `/internal/turn-media/${gameId}/render`, token, {
      answer,
      presents,
    });
    if (response.ok) {
      const blocks = await response.json();
      if (Array.isArray(blocks)) return blocks;
    }
  } catch {}
  return [UNAVAILABLE];
}
