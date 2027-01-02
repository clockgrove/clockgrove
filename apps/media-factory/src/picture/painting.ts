// Paintings of what a visitor perceives, and comic strips of a return. Each starts from the drawn
// picture of its moment, is read back by a second model and is sent only when code finds the reading
// exactly the record; otherwise the drawn picture is sent. Every call goes through the factory's making,
// so it spends from the owner's one budget.

import {
  AnswerHistory,
  describePaintingFacts,
  placeSentence,
  type TurnAnswer,
} from "@clockgrove/client";
import {
  type PaintingScene,
  painterIdentity,
  paintingKey,
  paintingScene,
} from "@clockgrove/contracts";
import { closeUp, picturePieces } from "../../../../infra/media-factory.js";
import type { Report } from "../diagnostics.js";
import type { MakingJobs, PassHolder } from "../making.js";
import type { MadeMedia, PaintingShelf } from "../ports.js";
import { altText, changesIn } from "./alt.js";
import { AI_LABEL, createCheck, digestOf, oneAtATime, sha256, type Unmade } from "./check.js";
import { type Drawing, draw, drawing } from "./draw.js";
import type { Look } from "./look.js";
import {
  BOARD_FACTS,
  compare,
  type Facts,
  type Form,
  factBoard,
  factsOf,
  fitsPainting,
  paintRequest,
  readRequest,
} from "./paint.js";
import { samplesFor, withSamples } from "./samples.js";
import { buildView, decodeAnswer, decodeSeen, type View } from "./view.js";

/** From the issue: a strip has at most six panels. */
export const MAX_PANELS = 6;
/** The one dark picture, the same bytes in every dark place: nothing of the place is shown. */
export const DARK_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512"><rect width="512" height="512" fill="#000000"/></svg>';
export const DARK_ALT = "It is dark.";

/** Why the visitor asked: they looked around, or came back. A move asks only for the drawn picture. */
export type Asked = "look" | "return";
/** Why a drawn picture was sent instead of a painting. */
export type Unpainted = "unchanged" | "overflow" | Unmade;

export type Shown =
  | {
      readonly painted: true;
      readonly madeBy: "ai";
      readonly type: string;
      /** The painting's bytes in base64, carrying the AI mark. */
      readonly image: string;
      readonly alt: string;
      readonly view: View;
    }
  | (Drawing & {
      readonly painted: false;
      readonly type: "image/svg+xml";
      readonly alt: string;
      readonly view: View;
      readonly why: Unpainted;
    })
  | (Drawing & {
      readonly painted: false;
      readonly type: "image/svg+xml";
      readonly alt: string;
      readonly why: "dark";
    });

/** `invalid`: not answers of one visitor; `nothing`: no place to show; `superseded`: a newer one came. */
export type PaintingResult = Shown | "invalid" | "nothing" | "superseded";
export type StripResult =
  | { readonly panels: readonly Shown[] }
  | "invalid"
  | "nothing"
  | "superseded";

export interface Paintings {
  paint(
    holder: PassHolder,
    body: {
      readonly answer: unknown;
      readonly before?: unknown;
      readonly seen?: unknown;
      readonly asked: unknown;
      readonly closeUp?: unknown;
    },
    signal: AbortSignal,
  ): Promise<PaintingResult>;
  strip(
    holder: PassHolder,
    body: { readonly panels: unknown; readonly before?: unknown },
    signal: AbortSignal,
  ): Promise<StripResult>;
}

export interface PaintingsDeps {
  readonly factory: Pick<MakingJobs, "make" | "read" | "makers" | "countPainting">;
  readonly look: Look | undefined;
  readonly shelf: PaintingShelf;
  readonly qualification?: { model: string | undefined };
  readonly deadlineMs?: number;
  readonly report?: Report;
  readonly captionChanges?: boolean;
}

/** Something of the visitor's changed since the answer before, or the game says it did. */
function changed(view: View, answer: TurnAnswer): boolean {
  if ((answer.changes?.length ?? 0) > 0) return true;
  const since = view.since;
  if (since === undefined) return true;
  return changesIn(since, view.light, view.lightWords).length > 0;
}

export function createPaintings(deps: PaintingsDeps): Paintings {
  const { factory, look, shelf } = deps;
  // A painting for another style is another painting: the style and every piece name the look.
  const lookDigest = digestOf(look);
  const art = picturePieces(look?.pieces.keys() ?? [], look);
  const check = createCheck<Form>({
    ...(deps.qualification && { qualification: deps.qualification }),
    factory,
    shelf,
    ...(deps.deadlineMs === undefined ? {} : { deadlineMs: deps.deadlineMs }),
    board: async () => readRequest(await factBoard()),
    readsBoard: (form) => compare(BOARD_FACTS, form) === "match",
  });
  // One painting, and one strip, under way per visitor: a newer request drops the older.
  const alone = oneAtATime();

  const drawn = (view: View, why: Unpainted): Shown => ({
    painted: false,
    type: "image/svg+xml",
    ...drawing((used) => draw(view, look, deps.captionChanges, used)),
    alt: altText(view),
    view,
    why,
  });
  const dark: Shown = {
    painted: false,
    type: "image/svg+xml",
    svg: DARK_SVG,
    alt: DARK_ALT,
    why: "dark",
  };

  async function moment(
    holder: PassHolder,
    answer: TurnAnswer,
    view: View,
    signal: AbortSignal,
    crop?: ReturnType<typeof closeUp.parse>,
  ): Promise<Shown> {
    if (view.light === "dark") return dark;
    const scene = paintingScene(answer, { ...art, ...crop });
    if (!scene) return dark;
    let facts: Facts;
    try {
      facts = factsOf(scene);
    } catch {
      return drawn(view, "overflow");
    }
    if (!fitsPainting(scene, look, facts)) return drawn(view, "overflow");
    const makers = factory.makers();
    const key = await paintingKey(
      scene,
      lookDigest,
      painterIdentity({ model: makers?.painter ?? "", ...makers?.painterOptions }),
    );
    const name = sha256(
      JSON.stringify([holder.world, holder.holder, answer.gameId, answer.guestId, key]),
    );
    let expected = facts;
    const result = await check(
      holder.world,
      name,
      {
        request: () => paintRequest(scene, look),
        async reading(media) {
          const sheet = await samplesFor(scene, facts, look);
          expected = sheet.expected;
          return readRequest(await withSamples(media, sheet.samples), facts);
        },
        verdict: (form) => compare(expected, form, deps.report),
      },
      signal,
    );
    return result.ok ? painted(result.media, view, scene) : drawn(view, result.why);
  }

  function painted(media: MadeMedia, view: View, scene: PaintingScene): Shown {
    const things = scene.things.map(({ name, count, holder }) =>
      [name, count && `×${count}`, holder && `held by ${holder}`].filter(Boolean).join(" "),
    );
    // A world keeps this text with the painting, which is the same whoever the visitors are.
    const people = scene.people.map(({ name, kind }) =>
      kind === "visitor" ? name : `${name} (${kind})`,
    );
    const states = [scene, ...scene.things, ...scene.people].flatMap((entry) =>
      (entry.states ?? []).map(
        (words) => `${"place" in entry ? entry.place : entry.name}: ${words}`,
      ),
    );
    return {
      painted: true,
      madeBy: "ai",
      type: media.mediaType,
      image: Buffer.from(media.bytes).toString("base64"),
      alt: `${AI_LABEL} ${placeSentence(scene.place, view)} Ways out: ${scene.ways.join(", ") || "none"}. Here: ${things.join(", ") || "nothing"}. With you: ${people.join(", ") || "no one"}.${states.length ? ` ${states.join(" ")}` : ""}`,
      view,
    };
  }

  return {
    async paint(holder, body, signal) {
      const crop = closeUp.optional().safeParse(body.closeUp);
      if (!crop.success) return "invalid";
      let answer: TurnAnswer;
      let view: View | undefined;
      try {
        if (body.asked !== "look" && body.asked !== "return") return "invalid";
        answer = decodeAnswer(body.answer);
        view = buildView(
          answer,
          body.before === undefined ? undefined : decodeAnswer(body.before),
          decodeSeen(body.seen),
          look?.facts,
        );
      } catch {
        return "invalid";
      }
      if (view === undefined) return "nothing";
      const shown = view;
      return alone(JSON.stringify([holder.world, holder.holder]), signal, (mine) =>
        body.asked === "return" && shown.light !== "dark" && !changed(shown, answer)
          ? Promise.resolve(drawn(shown, "unchanged"))
          : moment(holder, answer, shown, mine, crop.data),
      );
    },

    async strip(holder, body, signal) {
      const moments = stripMoments(body, look?.facts);
      if (typeof moments === "string") return moments;
      return alone(JSON.stringify([holder.world, holder.holder, "strip"]), signal, async (mine) => {
        const panels: Shown[] = [];
        for (const { answer, view } of moments) {
          const panel = await moment(holder, answer, view, mine);
          panels.push(
            panel.painted
              ? {
                  ...panel,
                  alt:
                    panel.alt +
                    " " +
                    describePaintingFacts(view, answer.lightLeft, answer.changes).alt,
                }
              : panel,
          );
        }
        return { panels };
      });
    },
  };
}

export function stripMoments(
  body: { panels: unknown; before?: unknown },
  facts?: readonly string[],
) {
  const moments: { answer: TurnAnswer; view: View }[] = [];
  try {
    if (!Array.isArray(body.panels) || body.panels.length < 1 || body.panels.length > MAX_PANELS)
      return "invalid";
    let last = body.before === undefined ? undefined : decodeAnswer(body.before);
    // Each panel is judged against every answer before it, back to the visitor's first turn.
    const history = new AnswerHistory();
    for (const panel of body.panels) {
      const answer = decodeAnswer(panel);
      // Only this visitor's own answers, in the order the game gave them: a true account.
      if (
        last !== undefined &&
        (last.gameId !== answer.gameId ||
          last.guestId !== answer.guestId ||
          last.turn >= answer.turn)
      )
        return "invalid";
      const view = buildView(answer, last, history.add(answer, last), facts);
      if (view === undefined) return "nothing";
      moments.push({ answer, view });
      last = answer;
    }
  } catch {
    return "invalid";
  }
  return moments;
}
