// Sends one file with the ticket from the link to this desk, and says how its check went.
import { answerState, describe, readTicket, say } from "/upload/say.js";

const element = (id) => document.getElementById(id);
const status = element("status");
const form = element("send");
const ticket = location.hash.slice(1);
const claims = readTicket(ticket);

function show(state) {
  status.textContent = say({ kind: claims?.kind, ...state });
}

const expired = () => claims.exp * 1000 <= Date.now();

if (claims === undefined) show({ state: "incomplete" });
else if (expired()) show({ state: "expired" });
else {
  const words = describe(claims);
  document.title = words.title;
  element("title").textContent = words.title;
  element("where").textContent = words.where;
  element("checks").textContent = words.checks;
  element("who").textContent = words.who;
  element("choose-label").textContent = words.choose;
  element("make-label").textContent = words.make;
  element("choose").accept = words.accept;
  element("make").accept = words.accept;
  // A photo is taken with the back camera; a recording with the device's own recorder.
  element("make").setAttribute("capture", claims.kind === "photo" ? "environment" : "user");
  form.hidden = false;

  let file;
  for (const id of ["choose", "make"])
    element(id).addEventListener("change", (event) => {
      file = event.target.files?.[0];
      if (file !== undefined) show({ state: "chosen" });
    });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (file === undefined) return show({ state: "none" });
    if (expired()) {
      form.hidden = true;
      return show({ state: "expired" });
    }
    // The link works once: the form goes as the file does.
    form.hidden = true;
    status.focus();
    show({ state: "checking" });
    let answer;
    try {
      const response = await fetch("/upload/intake", {
        method: "POST",
        headers: { authorization: `Bearer ${ticket}`, "content-type": "application/octet-stream" },
        body: file,
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
      });
      answer = await response.json();
    } catch {
      answer = undefined;
    }
    show(answerState(answer));
  });
}
