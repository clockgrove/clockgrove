import { WebGraybox } from "./graybox.js";
import { loadPack } from "./load.js";
import { clearSavedSession, createSession, readFeedback, replayFeedback } from "./session.js";
import type { Feedback } from "./target.js";

declare const TEST_BUILD: boolean;
const canvas = document.querySelector<HTMLCanvasElement>("canvas")!;
const status = document.querySelector<HTMLElement>("#status")!;
const target = new WebGraybox(
  canvas,
  document.querySelector<HTMLElement>("#captions")!,
  document.querySelector<HTMLElement>("#notices")!,
);
const pack = await loadPack("./pack");
const initialSaved = localStorage.getItem("clockgrove.local-session");
let reset = () => clearSavedSession(localStorage, initialSaved);
document.querySelector("#new-world")!.addEventListener("click", async () => {
  try {
    await reset();
    location.reload();
  } catch (error) {
    status.textContent = String(error);
  }
});
const session = await createSession(pack, target, localStorage).catch((error) => {
  status.textContent = String(error);
  throw error;
});
reset = session.reset;
const encounters = document.querySelector<HTMLElement>("#encounters")!;
const drawEncounters = () => {
  encounters.replaceChildren();
  for (const encounter of session.confrontations) {
    const panel = document.createElement("section");
    panel.dataset.encounter = encounter.id;
    const text = document.createElement("p");
    text.textContent = `${encounter.kind}: ${encounter.id} — ${encounter.phase}. ${
      encounter.phase === "tell"
        ? encounter.tell
        : encounter.phase === "opening"
          ? "An opening. Act now or wait."
          : encounter.phase === "ready"
            ? "Meet the resident, then interact to begin."
            : `You ${encounter.phase === "win" ? "won" : "lost"}. The world remembers.`
    }`;
    panel.append(text);
    const actions =
      encounter.phase === "ready"
        ? ["Meet resident", "Interact"]
        : encounter.phase === "tell" || encounter.phase === "opening"
          ? ["Meet resident", "Wait", "Act"]
          : [];
    for (const label of actions) {
      const button = document.createElement("button");
      button.textContent = label;
      button.addEventListener("click", async () => {
        for (const control of encounters.querySelectorAll("button")) control.disabled = true;
        try {
          if (label === "Meet resident") await session.approach(encounter.id);
          else
            await session.confront(
              encounter.id,
              label === "Wait" ? "wait" : label === "Act" ? "act" : undefined,
            );
          status.textContent = "Ready";
        } catch (error) {
          status.textContent = String(error);
        }
        drawEncounters();
      });
      panel.append(button);
    }
    encounters.append(panel);
  }
};
drawEncounters();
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
  if (
    event.target instanceof HTMLTextAreaElement ||
    (event.target instanceof HTMLButtonElement && (event.key === "Enter" || event.key === " "))
  )
    return;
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
  void session.moveBy(delta.map(BigInt)).catch((error) => {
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
