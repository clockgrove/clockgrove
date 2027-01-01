import { decodeNotebookPage, type NotebookEntry, type NotebookPage } from "@clockgrove/client";
import { type DrawnFrame, drawBoard, drawing, type Thread } from "./draw.js";
import type { Look } from "./look.js";

// A reported source belongs to the speaker. Never use the subjects of a telling to stage it.
function thread(entry: NotebookEntry, look: Look | undefined): Thread {
  if (entry.kind === "told") {
    const sources = entry.sources ?? [];
    return {
      source: sources.some((s) => s.way === "guessed") ? "Told · Guessed" : "Told",
      pins: [{ name: entry.by.name, piece: look?.pieces.get(`person.${entry.by.kind}`) }],
      notes: [entry.text, ...sources.map((s) => `Speaker (${s.way}) “${s.claim}” — ${s.words}`)],
    };
  }
  return {
    source: entry.heard ? "Heard" : "Saw",
    pins: entry.about.map(({ kind, name }) => {
      // Only use a sign for a name the page gives. No lookup by internal space id.
      const key =
        kind === "place"
          ? name === "Darkness"
            ? undefined
            : look?.places.get(name)?.sign
          : kind === "person"
            ? "person.inhabitant"
            : "thing";
      return { name, piece: key ? look?.pieces.get(key) : undefined };
    }),
    notes: [entry.text],
  };
}

/** One read, with at most the words already released to this player by play_games. */
export function notebookBoard(
  body: Record<string, unknown>,
  look: Look | undefined,
): DrawnFrame | undefined {
  if (Object.keys(body).some((key) => key !== "notebook" && key !== "revealed")) return;
  const { revealed } = body;
  if (revealed !== undefined && typeof revealed !== "string") return;
  let page: NotebookPage;
  try {
    page = decodeNotebookPage(body.notebook);
  } catch {
    return;
  }
  const threads = page.entries.map((entry) => thread(entry, look));
  const title = page.partial ? "Notebook (partial)" : "Notebook";
  const alt = [
    title,
    ...threads.map(({ source, pins, notes }) =>
      [source, ...pins.map((pin) => pin.name), ...notes].join(" · "),
    ),
  ];
  if (revealed) alt.push("What really happened", revealed);
  return {
    ...drawing((used) => drawBoard(title, threads, revealed, used, look?.font)),
    alt: alt.join("\n"),
  };
}
