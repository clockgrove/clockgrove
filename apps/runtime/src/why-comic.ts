import { Buffer } from "node:buffer";
import { NOTEBOOK_ASPECTS, type NotebookChange, type NotebookPage } from "@clockgrove/contracts";
import { paints, paintWhy, type WorldMedia } from "./world-media.js";

type Moment = { missed: true } | { caption: string; thing: string };

function panels(step: NotebookChange, count: number): Moment[] {
  if (step.kind === "missed") return [{ missed: true }];
  const { thing, from, how, to, tool, used, after } = step;
  const aspect = NOTEBOOK_ASPECTS.includes(how);
  const before = from ? `${thing} was ${from}.` : undefined;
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
  const withWhat = aspect ? tool : how === "collapse" ? undefined : (used ?? tool);
  const act =
    aspect && !step.act
      ? `The ${how} of ${thing} changed.`
      : `${action}${withWhat ? " with " + withWhat : ""}.`;
  const outcome = aspect
    ? `${thing} was left ${to === "none" ? "with none" : to}.`
    : `${thing} became ${to}.`;
  const panel = (caption: string) => ({ caption, thing });
  if (count === 1)
    return [panel(before ?? `${thing}'s earlier state is unknown.`), panel(act), panel(outcome)];
  if (count === 2) return [panel(act), panel(outcome)];

  // Keep the original single caption per step for longer chains.
  if (aspect) {
    const change = from ? `${thing} went from ${from} to ${to}.` : outcome;
    return [panel(step.act ? `${act} ${change}` : change)];
  }
  return [panel([before, act, outcome].filter(Boolean).join(" "))];
}

export async function whyComic(
  page: NotebookPage,
  why: true | string,
  factory: WorldMedia | undefined,
  visitor: Parameters<typeof paintWhy>[1],
) {
  const steps = page.changes ?? [];
  // #3338: expand only short chains, keep the latest six otherwise.
  const moments = steps.slice(-6).flatMap((step) => panels(step, steps.length));
  const captions = moments.map((moment) =>
    "missed" in moment ? "Something happened that you didn't see." : moment.caption,
  );
  const words = { steps, captions };
  const unseen = moments.every((moment) => "missed" in moment);
  const reason = unseen
    ? "You didn't see any changes."
    : page.partial
      ? "The history is incomplete."
      : !factory
        ? "This world has pictures off."
        : !paints(factory.settings)
          ? "This world has no live painter."
          : undefined;
  if (reason || !factory) {
    const reasonCode = unseen ? "nothing" : page.partial ? "incomplete" : "off";
    return { ...(why === true && words), reason, reasonCode };
  }
  const key = Buffer.from(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(moments))),
  ).toString("hex");
  if (why === true) return { ...words, key };
  if (why !== key) return { reasonCode: "superseded", reason: "The causes changed. Ask again." };
  try {
    return await paintWhy(factory, visitor, moments);
  } catch {
    return { reasonCode: "unavailable", reason: "The strip could not be made." };
  }
}
