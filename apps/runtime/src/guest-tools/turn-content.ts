import { turnSnapshot } from "../turn-radio.js";
import type { ShownFile } from "./opened-file.js";
import { type Fields, message } from "./schema.js";
import type { SharedPlay } from "./shared-play.js";

type Block = ShownFile | { type: "text"; text: string };

const UNAVAILABLE: Block = {
  type: "text",
  text: "Pictures and sound are unavailable just now.",
};

type TurnResult = { content: Block[]; clip?: string; available?: string[] };

async function turnResult(response: Response): Promise<TurnResult> {
  const body = response.ok ? message(await response.json()) : undefined;
  if (Array.isArray(body?.content))
    return {
      content: body.content,
      ...(Array.isArray(body.available) && { available: body.available }),
      ...(typeof body.clip === "string" && { clip: body.clip }),
    };
  return { content: [UNAVAILABLE] };
}

export async function visitorTurn(
  shared: SharedPlay,
  token: string,
  result: Fields,
  {
    fresh,
    turnMedia,
    presents,
    clip,
  }: {
    readonly fresh: boolean;
    readonly turnMedia?: unknown;
    readonly presents?: unknown;
    clip: string | undefined;
  },
): Promise<TurnResult> {
  if (
    turnMedia === undefined ||
    (turnMedia === "preferred" && (!result.look || result.unobserved !== undefined)) ||
    (turnMedia !== "available" && message(result.outcome)?.status === "refused")
  )
    return { content: [] };
  const missing = { content: [UNAVAILABLE] };
  if (result.unobserved !== undefined) return missing;
  try {
    const snapshot = clip ? undefined : turnSnapshot(result);
    if (snapshot && !fresh) snapshot.replay = true;
    if (!clip && !snapshot && turnMedia !== "available") return missing;
    const response = await shared.send(
      "runtime",
      "/v1/runtime/visitors/turn",
      token,
      {
        scope: { version: 1, ...(await shared.authorizedScope(token)) },
        turnMedia,
        ...(clip && { clip }),
        presents,
      },
      undefined,
      snapshot,
    );
    return await turnResult(response);
  } catch {}
  return missing;
}

/** Render only a successful game response, never tool arguments or a stored MCP attachment. */
export async function turnContent(
  shared: SharedPlay,
  gameId: string,
  token: string,
  args: Fields,
  answer: Fields,
): Promise<TurnResult> {
  if (answer.gameId !== gameId || typeof answer.guestId !== "string") return { content: [] };
  try {
    const { presents, turnMedia, clip } = args;
    const response = await shared.send("games", `/internal/turn-media/${gameId}/render`, token, {
      answer,
      presents,
      turnMedia: clip ? "radio" : turnMedia,
      clip,
    });
    return await turnResult(response);
  } catch {}
  return { content: [UNAVAILABLE] };
}
