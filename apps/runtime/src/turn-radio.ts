import { MAX_SHOWN_BYTES, MEDIA_REFUSAL_SENTENCES, mediaEntitlements } from "@clockgrove/contracts";
import { type DeskAccess, readCapped, type readMediaSettings } from "./media-desk.js";

/** Supplied by the adapter in process, never decoded from the HTTP caller's body. */
export type TurnRadio = { clip: string } | { world: object; before?: object };
// Both local and deployed MCP dispatch the same Request object in process. An HTTP
// caller cannot set this association, even by posting an identical body.
export const guestRadio = new WeakMap<Request, TurnRadio>();
const text = (text: string) => ({ type: "text" as const, text });
const unavailable = (reason = "It isn't available just now.") => ({
  content: [text(`Sound clip unavailable. ${reason}`)],
});

// Decision: allow a quarter second for desk admission. Rendering has its own desk deadline.
// A collection may also have to transfer the whole inline file.
const ADMISSION_MS = 250;
const COLLECTION_MS = 2000;
const MAX_ENCODED = (MAX_SHOWN_BYTES * 4) / 3;

export async function turnRadio(
  desk: DeskAccess | undefined,
  request: TurnRadio,
  show: boolean,
  scope: Parameters<typeof readMediaSettings>[1],
  principal: string,
  { allowed, granted }: Parameters<typeof readMediaSettings>[3],
) {
  if (!desk) return unavailable("The media desk is off.");
  const { voice } = mediaEntitlements(allowed, granted, { presents: "sound", budgetSpent: false });
  if (!voice.allowed) return unavailable(MEDIA_REFUSAL_SENTENCES[voice.reason]);
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(
    () => controller.abort(),
    "clip" in request ? COLLECTION_MS : ADMISSION_MS,
  );
  async function ask(port: DeskAccess) {
    // /radio itself checks the budget before accepting a turn, including on collection.
    const pass = await port.signer.pass(scope, principal, ["voice"]);
    if (signal.aborted) return unavailable();
    const response = await port.fetch(`${port.url}/radio`, {
      method: "POST",
      redirect: "manual",
      signal,
      headers: { authorization: `Bearer ${pass}`, "content-type": "application/json" },
      body: JSON.stringify("clip" in request ? request : { ...request, defer: true }),
    });
    if (!response.ok)
      return unavailable(
        response.status === 402 ? MEDIA_REFUSAL_SENTENCES.budget_spent : undefined,
      );
    const bytes = await readCapped(response, MAX_ENCODED);
    if (!bytes) return unavailable();
    const body = JSON.parse(new TextDecoder().decode(bytes));
    if (
      response.status === 202 &&
      typeof body.clip === "string" &&
      /^[0-9a-f-]{36}$/u.test(body.clip)
    )
      return {
        clip: body.clip,
        content: [
          text(
            `Sound clip pending. Call play_look with this player's token and clip "${body.clip}" to collect it. Include presents for audio.`,
          ),
        ],
      };
    if (body.sent !== true)
      return unavailable(body.why === "budget" ? MEDIA_REFUSAL_SENTENCES.budget_spent : undefined);
    if (!Array.isArray(body.transcript)) return unavailable();
    const transcript = body.transcript
      .map(({ name, speaker, words }: { name?: string; speaker?: string; words?: string }) =>
        typeof words === "string" ? (speaker ? `${speaker}: ${words}` : words) : name,
      )
      .join(" ")
      .trim();
    if (!transcript) return unavailable();
    const description = text(`Clip transcript: ${transcript}`);
    if (!show) return { content: [description] };
    if (body.type !== "audio/mpeg" || typeof body.audio !== "string" || !body.audio)
      return unavailable();
    return { content: [description, { type: "audio", mimeType: body.type, data: body.audio }] };
  }
  try {
    return await Promise.race([
      ask(desk).catch(() => unavailable()),
      new Promise<ReturnType<typeof unavailable>>((resolve) =>
        signal.addEventListener("abort", () => resolve(unavailable("The desk took too long."))),
      ),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
