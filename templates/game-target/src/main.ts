import { WebGraybox } from "./graybox.js";
import { loadPack } from "./load.js";
import { createSession, readFeedback, replayFeedback } from "./session.js";
import type { Feedback } from "./target.js";

declare const TEST_BUILD: boolean;
const canvas = document.querySelector<HTMLCanvasElement>("canvas")!;
const status = document.querySelector<HTMLElement>("#status")!;
const target = new WebGraybox(canvas, document.querySelector<HTMLElement>("#captions")!);
const pack = await loadPack("./pack");
const session = await createSession(pack, target);
const form = document.querySelector<HTMLDialogElement>("dialog")!;
let lastFeedback: Feedback | undefined;
if (TEST_BUILD) {
  document.querySelector("#feedback-help")!.removeAttribute("hidden");
  document.querySelector("form")!.addEventListener("submit", (event) => {
    event.preventDefault();
    const note = document.querySelector<HTMLTextAreaElement>("textarea")!.value;
    void session
      .feedback(note)
      .then((record) => {
        lastFeedback = record;
        form.close();
        session.resume();
      })
      .catch((error) => {
        status.textContent = String(error);
      });
  });
  form.addEventListener("cancel", () => session.resume());
}
window.addEventListener("keydown", (event) => {
  if (event.target instanceof HTMLTextAreaElement) return;
  if (TEST_BUILD && event.key.toLowerCase() === "f" && !session.paused) {
    event.preventDefault();
    try {
      session.pause();
      form.showModal();
    } catch (error) {
      status.textContent = String(error);
    }
    return;
  }
  // Interaction is defined only for side-on views (docs/protocols/game-target.md).
  if (
    pack.layout.view.camera === "side-on" &&
    (event.key === "Enter" || event.key === " ") &&
    !session.paused
  ) {
    event.preventDefault();
    void session.interact().catch((error) => {
      status.textContent = String(error);
    });
    return;
  }
  if (
    pack.layout.view.camera === "side-on" &&
    (event.key === "ArrowUp" || event.key === "ArrowDown")
  )
    return;
  const deltas: Record<string, number[]> = {
    ArrowRight: [10, 0],
    ArrowLeft: [-10, 0],
    ArrowUp: [0, -10],
    ArrowDown: [0, 10],
  };
  const delta = deltas[event.key];
  if (!delta || session.paused) return;
  event.preventDefault();
  const player = session
    .current()
    .entities.find((entity) => entity.objectId === pack.layout.actors[0]!.id)!;
  void session
    .move(player.pose.coordinates.map((value, index) => BigInt(value) + BigInt(delta[index] ?? 0)))
    .catch((error) => {
      status.textContent = String(error);
    });
});
if (TEST_BUILD)
  Object.assign(window, {
    gameTarget: {
      session,
      pack,
      target,
      get lastFeedback() {
        return lastFeedback;
      },
      replay: (record: Feedback) => replayFeedback(pack, record),
      readFeedback,
    },
  });
status.textContent = "Ready";
