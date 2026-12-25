// Telling a world that the desk no longer keeps one of its items (issue 1930).

/** The world's route for the desk's message. */
export const GONE_PATH = "/v1/runtime/media/gone";
// Decision: the owner waits at most 10 s for the world; the world's next comparison is the retry.
const TELL_TIMEOUT_MS = 10_000;

/** Sends the signed message to `world`, the `iss` of its tickets; true once the world took it. */
export type TellWorld = (world: string, token: string) => Promise<boolean>;

/** A world's origin, or undefined unless it is https, or http on this machine. */
export function worldUrl(text: string): string | undefined {
  if (!URL.canParse(text)) return undefined;
  const { protocol, hostname, origin } = new URL(text);
  const loopback = hostname === "localhost" || hostname === "127.0.0.1";
  return protocol === "https:" || (protocol === "http:" && loopback) ? origin : undefined;
}

/**
 * One attempt per message: a world that didn't get it finds the item missing when it next compares.
 * A world names itself by its own address; `fixed` is the address of one that has none to name.
 */
export function tellWorld(fixed?: string): TellWorld {
  return async (world, token) => {
    const origin = worldUrl(fixed ?? world);
    if (origin === undefined) return false;
    const response = await fetch(`${origin}${GONE_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(TELL_TIMEOUT_MS),
    });
    await response.body?.cancel();
    return response.ok;
  };
}
