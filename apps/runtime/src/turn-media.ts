import { Buffer } from "node:buffer";
import { MAX_SHOWN_BYTES, MEDIA_REFUSAL_SENTENCES } from "@clockgrove/contracts";
import type { DeskAccess, readMediaSettings } from "./media-desk.js";
import type { TurnPreferences } from "./private-game-store.js";
import { readCapped } from "./read-capped.js";

// One budget-read interval for the whole answer, including both renders. A stalled
// transport must not hold the words even if it ignores cancellation.
const TURN_WAIT_MS = 2_000;
// Bound the desk envelope before decoding it, allowing the same space as an
// inline file after base64 encoding. The words must survive an oversized reply.
const MAX_ENCODED = (MAX_SHOWN_BYTES * 4) / 3;
type Kind = "picture" | "ambient_sound";
type Settings = Awaited<ReturnType<typeof readMediaSettings>>;
const words = (text: string) => ({ type: "text" as const, text });
const missing = (kind: Kind, reason = "It isn't available just now.") =>
  words(`${kind === "picture" ? "Picture" : "Sound clip"} unavailable. ${reason}`);

async function make(
  desk: DeskAccess,
  settings: Settings,
  kind: Kind,
  answer: object,
  show: boolean,
) {
  const gate = settings.media[kind];
  if (!gate.allowed) return [missing(kind, MEDIA_REFUSAL_SENTENCES[gate.reason])];
  if (!("mediaPass" in settings)) return [missing(kind)];
  const picture = kind === "picture";
  const response = await desk.fetch(`${desk.url}/${picture ? "pictures" : "sounds"}`, {
    method: "POST",
    redirect: "error",
    headers: { authorization: `Bearer ${settings.mediaPass}`, "content-type": "application/json" },
    body: JSON.stringify({ answer }),
  });
  if (!response.ok)
    return [
      missing(kind, response.status === 402 ? MEDIA_REFUSAL_SENTENCES.budget_spent : undefined),
    ];
  const bytes = await readCapped(response, MAX_ENCODED);
  if (!bytes) return [missing(kind)];
  const body = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  const description = picture
    ? body.alt
    : Array.isArray(body.transcript)
      ? body.transcript.map((line) => (typeof line?.words === "string" ? line.words : "")).join(" ")
      : "";
  if (typeof description !== "string" || !description.trim()) return [missing(kind)];
  const text = words(`${picture ? "Picture description" : "Clip transcript"}: ${description}`);
  if (!show) return [text, missing(kind, MEDIA_REFUSAL_SENTENCES.client_cannot)];
  const data =
    picture && typeof body.svg === "string" && body.svg.trim()
      ? Buffer.from(body.svg).toString("base64")
      : !picture && body.type === "audio/mpeg"
        ? body.audio
        : undefined;
  if (typeof data !== "string" || !data || data.length > MAX_ENCODED) return [text, missing(kind)];
  return [
    text,
    { type: picture ? "image" : "audio", mimeType: picture ? "image/svg+xml" : "audio/mpeg", data },
  ];
}

export async function renderTurn(
  desk: DeskAccess | undefined,
  choices: TurnPreferences,
  answer: object,
  presents: unknown,
  settings: (desk: DeskAccess, presents: "pictures" | "sound" | "both") => Promise<Settings>,
) {
  const kinds: Kind[] = [];
  if (choices.pictures) kinds.push("picture");
  if (choices.sound) kinds.push("ambient_sound");
  if (!desk) return kinds.map((kind) => missing(kind, "This game's media desk is off."));
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), TURN_WAIT_MS);
  const deadline = new Promise<null>((resolve) =>
    signal.addEventListener("abort", () => resolve(null)),
  );
  const bounded: DeskAccess = {
    ...desk,
    fetch: (url, init) => desk.fetch(url, { ...init, signal, redirect: "error" }),
  };
  try {
    // The adapter consumes the requested forms for their words. Only the app's
    // current declaration can authorize including bytes in its response.
    const read = settings(
      bounded,
      choices.pictures ? (choices.sound ? "both" : "pictures") : "sound",
    );
    const parts = await Promise.all(
      kinds.map(async (kind) => {
        const show =
          presents === "both" || presents === (kind === "picture" ? "pictures" : "sound");
        const result = read
          .then((value) => (signal.aborted ? null : make(bounded, value, kind, answer, show)))
          .catch(() => null);
        return (await Promise.race([result, deadline])) ?? [missing(kind)];
      }),
    );
    return parts.flat();
  } finally {
    clearTimeout(timer);
  }
}
