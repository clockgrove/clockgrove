import type { ShownFile } from "./opened-file.js";
import type { Fields } from "./schema.js";
import type { SharedPlay } from "./shared-play.js";

type Block = ShownFile | { type: "text"; text: string };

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
  return [{ type: "text", text: "Pictures and sound are unavailable just now." }];
}
