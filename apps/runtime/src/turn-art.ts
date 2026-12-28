import { MAX_SHOWN_BYTES, MEDIA_REFUSAL_SENTENCES, mediaEntitlements } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { type DeskAccess, readCapped, type readMediaSettings } from "./media-desk.js";
import type { VisitorReads } from "./routes/visitor-read.js";
import type { RuntimeScope } from "./types.js";

// The checked comic maker letters three to six panels. Read only the player's latest page.
const PANELS = 6;
export async function story(
  reads: VisitorReads,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
) {
  if (context.callerKind === "person" && context.personaId && context.worldMembershipId) {
    const page = await reads.guestPerceptions?.(scope, context, { latest: PANELS });
    return page?.items.map((item) =>
      "speech" in item
        ? { caption: item.speech.text, speaker: item.speech.speaker.name }
        : { caption: item.text },
    );
  }
  const page = await reads.notebook?.(scope, context, {});
  if (page && "entries" in page)
    return page.entries.slice(-PANELS).map((entry) => ({
      caption: entry.text,
      ...(entry.kind === "told" && { speaker: entry.by.name }),
    }));
  return undefined;
}

const text = (text: string) => ({ type: "text" as const, text });
// Match the desk's PAINT_DEADLINE_MS. A stalled transport cannot keep the answer open.
const WAIT_MS = 90_000;
const MAX_ENCODED = (MAX_SHOWN_BYTES * 4) / 3;

/** Explicit requests only. The desk checks the pass and budget before reading either body. */
export async function turnArt(
  desk: DeskAccess | undefined,
  form: "painting" | "strip",
  show: boolean,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
  { allowed, granted }: Parameters<typeof readMediaSettings>[3],
  reads: VisitorReads,
  answer: object,
) {
  const strip = form === "strip";
  const kind = strip ? "comic_strip" : "picture";
  const label = strip ? "Comic strip" : "Painting";
  const unavailable = (reason = "It isn't available just now.") => [
    text(`${label} unavailable. ${reason}`),
  ];
  if (!desk) return unavailable("The media desk is off.");
  const gate = mediaEntitlements(allowed, granted, {
    presents: show ? "pictures" : "text",
    budgetSpent: false,
  })[kind];
  if (!gate.allowed) return unavailable(MEDIA_REFUSAL_SENTENCES[gate.reason]);
  const controller = new AbortController();
  const { signal } = controller;
  async function make(port: DeskAccess) {
    const moments = strip ? await story(reads, scope, context) : undefined;
    if (strip && (!moments || moments.length < 3))
      return unavailable("A strip needs at least three moments you perceived.");
    const pass = await port.signer.pass(scope, context.principalId, [kind]);
    if (signal.aborted) return unavailable();
    const response = await port.fetch(`${port.url}/${strip ? "why-strips" : "paintings"}`, {
      method: "POST",
      redirect: "manual",
      signal,
      headers: { authorization: `Bearer ${pass}`, "content-type": "application/json" },
      body: JSON.stringify(
        strip
          ? { chain: { world: scope.worldId, visitor: context.personaId, moments } }
          : { answer, asked: "look" },
      ),
    });
    if (response.status === 402) return unavailable(MEDIA_REFUSAL_SENTENCES.budget_spent);
    if (response.status === 409) return unavailable("A newer request took its place.");
    if (!response.ok) return unavailable();
    const bytes = await readCapped(response, MAX_ENCODED);
    if (!bytes) return unavailable();
    const body = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    if (body.why === "budget") return unavailable(MEDIA_REFUSAL_SENTENCES.budget_spent);
    if (body.why === "dark") return unavailable("It is dark.");
    if (body.why === "timeout") return unavailable("The desk took too long.");
    if (body.painted === false) return unavailable("The desk couldn't make a verified picture.");
    if (
      body.painted !== true ||
      body.madeBy !== "ai" ||
      typeof body.alt !== "string" ||
      !body.alt.trim() ||
      typeof body.type !== "string" ||
      !/^image\/(?:png|jpeg|webp)$/u.test(body.type) ||
      typeof body.image !== "string" ||
      !body.image
    )
      return unavailable();
    return [
      text(`${strip ? "Private comic strip" : label}: ${body.alt}`),
      { type: "image" as const, mimeType: body.type, data: body.image },
    ];
  }
  const timer = setTimeout(() => controller.abort(), WAIT_MS);
  try {
    return await Promise.race([
      make(desk).catch(() => unavailable()),
      new Promise<ReturnType<typeof unavailable>>((resolve) =>
        signal.addEventListener("abort", () => resolve(unavailable("The desk took too long."))),
      ),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
