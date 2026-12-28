import {
  type PrivateGameAnswer as Answer,
  type NotebookPage,
  type PrivateGameWhyChain,
  WHY_PANELS,
  whyPanels,
} from "@clockgrove/client";
import { DeskFixture } from "./desk-request.js";

type Drawing = { svg: string; alt: string };
type Painting = { image: string; type: string; alt: string; madeBy: "ai" };
export class MediaDeskPictures extends DeskFixture {
  pending?: AbortController;
  turn(answer: Answer, before?: Answer): { answer: Answer; picture: Promise<Drawing | null> };
  turn(
    answer: Answer,
    before: Answer | undefined,
    asked: "look" | "return",
  ): { answer: Answer; picture: Promise<Drawing | Painting | null> };
  turn(answer: Answer, before?: Answer, asked?: "look" | "return") {
    this.pending?.abort();
    const body = this.body(answer, before);
    return { answer, picture: asked ? this.paint(body, asked) : this.draw(body) };
  }
  async paint(body: object, asked: string) {
    const pending = (this.pending = new AbortController());
    const result = await this.post<Drawing | Painting>(
      "paintings",
      "picture",
      { ...body, asked },
      pending.signal,
    );
    if (pending.signal.aborted) return null;
    if (!result?.alt) return this.draw(body);
    return "svg" in result ? { svg: result.svg, alt: result.alt } : result;
  }
  picture(answer: Answer) {
    return this.draw({ answer });
  }
  board(notebook: NotebookPage, ended?: { id: string; knowledge?: { words: string } }) {
    return this.draw({ notebook, revealed: ended?.knowledge?.words });
  }
  async draw(body: object) {
    const result = await this.post<Drawing>("pictures", "picture", body);
    if (!result?.svg || typeof result.alt !== "string") return null;
    if (this.settings?.forms?.includes("descriptions") && !result.alt.trim()) return null;
    return { svg: result.svg, alt: result.alt };
  }
  async strip(panels: Answer[], { awayMs, before }: { awayMs: number; before?: Answer }) {
    if (awayMs < 2 * 86400000) return null;
    const result = await this.post<{ panels: (Drawing | Painting)[] }>("strips", "picture", {
      panels,
      before,
    });
    return result?.panels ?? null;
  }
  showWhy(chain: PrivateGameWhyChain) {
    const captions = whyPanels(chain).map((p) => p.caption);
    const { gameId, guestId, thing, steps } = chain;
    const strip =
      captions.length < WHY_PANELS.least
        ? Promise.resolve(null)
        : this.post<Painting>("why-strips", "comic_strip", {
            chain: { gameId, guestId, thing, steps },
          }).then((result) => (result?.madeBy ? result : null));
    return { captions, strip };
  }
}
