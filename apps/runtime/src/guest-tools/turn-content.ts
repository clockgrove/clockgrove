import type { ShownFile } from "./opened-file.js";
import { type Fields, list, message } from "./schema.js";
import type { SharedPlay } from "./shared-play.js";

type Block = ShownFile | { type: "text"; text: string };

const UNAVAILABLE: Block = {
  type: "text",
  text: "Pictures and sound are unavailable just now.",
};

/** The desk's shared-space record, projected from the exact answer, including keyed replays. */
function radioTurn(result: Fields) {
  const look = message(result.look);
  const outcome = message(result.outcome);
  if (!look) return;
  const told = outcome?.text ?? outcome?.reason;
  const lines: Fields[] = typeof told === "string" ? [{ text: told }] : [];
  for (const item of list(result.items)) {
    const speech = message(item.speech);
    const speaker = message(speech?.speaker);
    if (speech && speaker) {
      const { name, kind } = speaker;
      lines.push(
        speech.kind === "emote"
          ? { text: `${name} ${speech.text}` }
          : { text: speech.text, speaker: { name, kind } },
      );
    } else if (typeof item.text === "string") lines.push({ text: item.text, change: item.change });
  }
  const world = {
    place: look.place,
    things: list(look.things).map(({ id, name }) => ({ id, name })),
    carried: look.inventory ?? [],
    heard: look.heard ?? [],
    lines,
    performed: outcome?.performed,
  };
  // A stationary act need not read the place aloud again. Never infer a prior
  // room or inventory from another request.
  return {
    world,
    ...(outcome && { before: { ...world, performed: undefined, lines: [], heard: [] } }),
  };
}

export async function visitorTurn(
  shared: SharedPlay,
  token: string,
  result: Fields,
  {
    turnMedia,
    presents,
    clip,
  }: { readonly turnMedia?: unknown; readonly presents?: unknown; clip: string | undefined },
): Promise<{ content: Block[]; clip?: string }> {
  if (turnMedia === undefined) return { content: [] };
  const missing = { content: [UNAVAILABLE] };
  if (result.unobserved !== undefined) return missing;
  try {
    const radio = clip ? { clip } : turnMedia === "pictures" ? undefined : radioTurn(result);
    if (turnMedia !== "pictures" && !radio) return missing;
    const response = await shared.send(
      "runtime",
      "/v1/runtime/visitors/turn",
      token,
      {
        scope: { version: 1, ...(await shared.authorizedScope(token)) },
        turnMedia,
        presents,
      },
      undefined,
      radio,
    );
    const body = response.ok ? message(await response.json()) : undefined;
    if (Array.isArray(body?.content))
      return { content: body.content, ...(typeof body.clip === "string" && { clip: body.clip }) };
  } catch {}
  return missing;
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
