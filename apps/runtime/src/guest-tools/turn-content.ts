import { type TurnChoices, type TurnSnapshot, turnSnapshot } from "../turn-radio.js";
import type { JoinedTurn } from "../visitor-turn.js";
import type { ShownFile } from "./opened-file.js";
import { actCaption } from "./outcomes.js";
import { type Fields, message } from "./schema.js";
import type { SharedPlay } from "./shared-play.js";

type Presentation = TurnChoices & {
  observedAt?: string;
  previous?: import("../turn-choices.js").SavedLook | null;
  turn?: JoinedTurn | undefined;
};

/** Only the in-process MCP adapter may attach a turn to a reauthorized request. */
export interface GuestTurn extends TurnSnapshot {
  replay?: boolean;
  choices?: Presentation;
}
/** A fresh, private look carries preferences only as far as the same answer's presentation. */
export const answerChoices = new WeakMap<object, Presentation>();
export const guestTurns = new WeakMap<Request, GuestTurn>();

type Block = ShownFile | { type: "text"; text: string; _meta?: { alt?: string; reason?: string } };

const UNAVAILABLE: Block = {
  type: "text",
  _meta: { reason: "unavailable" },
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
    (turnMedia !== "available" && message(result.outcome)?.status === "refused" && !result.items)
  )
    return { content: [] };
  const missing = { content: [UNAVAILABLE] };
  if (result.unobserved !== undefined) return missing;
  try {
    const snapshot: GuestTurn | undefined = clip ? undefined : turnSnapshot(result);
    const choices = answerChoices.get(result);
    if (snapshot && choices) snapshot.choices = choices;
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
    const turn = await turnResult(response);
    // Keep the player's sentence beside their picture, outside shared painting assets.
    const outcome = message(result.outcome);
    const caption = outcome && actCaption(outcome);
    if (
      caption &&
      turn.content.some(
        (part) => part.type === "image" || (part.type === "text" && !!part._meta?.alt),
      )
    )
      turn.content.unshift({ type: "text", text: caption });
    return turn;
  } catch {}
  return missing;
}
