// How the two guest tools that take a file send it (issue 2228): with the player's own guest token,
// as any of their requests, so the world decides about the sender on the request that carries it.
import type { FileSender } from "../mcp-file.js";
import type { GuestToolContext } from "./registry.js";
import { type SharedPlay, SharedRefusal } from "./shared-play.js";

export const SEND_SHARED = "shared_media_send";
export const SEND_GAME = "game_media_send";

/** A call whose `upload` was no file in base64. */
export const missingFile = (): Response =>
  Response.json({ error: "invalid_file" }, { status: 400 });

export const isKind = (kind: unknown): kind is "photo" | "sound" =>
  kind === "photo" || kind === "sound";

/** A call whose arguments before its file aren't those of its tool: nothing is asked or sent. */
const early = () =>
  Response.json(
    {
      error: "file_not_last",
      reason: "Put the file last, after who is sending it, where it goes and its kind.",
    },
    { status: 400 },
  );

/** Sends an exchange's file to the private game its call names, else to the shared world. */
export const sendGuestFile =
  (call: GuestToolContext["call"], play: () => SharedPlay): FileSender =>
  ({ name, args }, file) => {
    if (name !== SEND_SHARED && name !== SEND_GAME) return undefined;
    const { token, gameId, kind, agree, ...unknown } = args;
    if (typeof token !== "string" || !isKind(kind) || Object.keys(unknown).length > 0)
      return Promise.resolve(early());
    if (name === SEND_GAME)
      return typeof gameId === "string" && /^[a-f0-9-]{36}$/u.test(gameId)
        ? sendToGame(call, { token, gameId, kind, agree }, file)
        : Promise.resolve(early());
    if (gameId !== undefined) return Promise.resolve(early());
    return sendToWorld(play(), { token, kind, agree }, file);
  };

async function sendToGame(
  call: GuestToolContext["call"],
  sent: { token: string; gameId: string; kind: string; agree: unknown },
  file: ReadableStream<Uint8Array>,
): Promise<Response> {
  const { token, gameId, kind, agree } = sent;
  if (agree !== undefined) {
    const body = JSON.stringify({ version: 1, agree });
    const agreed = await call(`/${gameId}/media/consent`, token, { method: "POST", body });
    if (!agreed.ok) return agreed;
  }
  const query = new URLSearchParams({ version: "1", kind });
  const init = { method: "POST", body: file, duplex: "half" } as RequestInit;
  return call(`/${gameId}/media/send?${query}`, token, init);
}

async function sendToWorld(
  shared: SharedPlay,
  sent: { token: string; kind: string; agree: unknown },
  file: ReadableStream<Uint8Array>,
): Promise<Response> {
  const { token, kind, agree } = sent;
  try {
    const scope = await shared.scopeOf(token);
    if (agree !== undefined)
      await shared.required("runtime", "/v1/runtime/media/consent", token, {
        version: 1,
        ...scope,
        agree,
      });
    const query = new URLSearchParams({ version: "1", ...(scope as Record<string, string>), kind });
    return await shared.send("runtime", `/v1/runtime/media/send?${query}`, token, file);
  } catch (error) {
    if (!(error instanceof SharedRefusal)) throw error;
    return Response.json(error.body, { status: Number(error.body.status ?? 400) });
  }
}
