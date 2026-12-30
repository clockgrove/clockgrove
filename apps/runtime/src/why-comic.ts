import { Buffer } from "node:buffer";
import { NOTEBOOK_ASPECTS, type NotebookChange, type NotebookPage } from "@clockgrove/contracts";
import { paintWhy, type WorldMedia } from "./world-media.js";

function caption(step: NotebookChange) {
  if (step.kind === "missed") return "Something happened that you didn't see.";
  const { thing, from, how, to, tool, used, after } = step;
  if (NOTEBOOK_ASPECTS.includes(how)) {
    const did = step.act ? `Action: ${step.act}${tool ? " with " + tool : ""}. ` : "";
    return `${did}${thing} ${from ? `went from ${from} to` : "was left"} ${to === "none" && !from ? "with none" : to}.`;
  }
  const before = from ? `${thing} was ${from}. ` : "";
  const action =
    how === "collapse"
      ? "It fell" + (after ? " after " + after + " gave way" : "")
      : how === "blow"
        ? "It was hit"
        : how === "mend"
          ? "It was mended"
          : how === "restore"
            ? "It was restored"
            : "Action: " + (step.act ?? how);
  const withWhat = how === "collapse" ? undefined : (used ?? tool);
  return `${before}${action}${withWhat ? " with " + withWhat : ""}. ${thing} became ${to}.`;
}

export async function whyComic(
  page: NotebookPage,
  why: true | string,
  factory: WorldMedia | undefined,
  visitor: Parameters<typeof paintWhy>[1],
) {
  const steps = page.changes ?? [];
  const captions = steps.map(caption);
  const words = { steps, captions };
  // Issue 2809: one panel per change or gap, latest six, no padding.
  const moments = steps
    .slice(-6)
    .map((step) =>
      step.kind === "missed" ? { missed: true } : { caption: caption(step), thing: step.thing },
    );
  const reason = page.partial
    ? "The history is incomplete."
    : moments.length < 3
      ? "A strip needs at least three steps."
      : !factory
        ? "This world has pictures off."
        : undefined;
  if (reason || !factory) return why === true ? { ...words, reason } : { reason };
  const key = Buffer.from(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(moments))),
  ).toString("hex");
  if (why === true) return { ...words, key };
  if (why !== key) return { reason: "The causes changed. Ask again." };
  try {
    return await paintWhy(factory, visitor, moments);
  } catch {
    return { reason: "The strip could not be made." };
  }
}
