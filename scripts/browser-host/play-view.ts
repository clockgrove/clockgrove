import { App } from "@modelcontextprotocol/ext-apps";

type Person = { id: string; name: string; kind: "visitor" | "inhabitant" };
type Action = Record<string, string>;
type Answer = {
  gameId: string;
  turn: number;
  score: number;
  outcome: string;
  look: { name?: string; description?: string };
  inventory: { name: string }[];
  people: Person[];
  sounds?: string[];
  refusal?: { code: string; reason: string };
};
type State = {
  answer: Answer;
  things: { id: string; name: string; carried: boolean }[];
  actions: Action[];
};
type Perception =
  | { kind: "speech"; speaker: Person; text: string }
  | { kind: "arrived" | "left" | "act"; person: Person; text?: string };
type Start = { answer: Answer; token?: string; opening?: string };

const app =
  window.parent === window ? undefined : new App({ name: "Clockgrove", version: "1.0.0" });
document.body.innerHTML = `
<style>
*{box-sizing:border-box}body{margin:auto;max-width:48rem;padding:1rem;color:#213831;background:#faf8ee;font:1rem/1.5 system-ui;overflow-wrap:anywhere}
h1,h2,p{margin:.3rem 0} h1{font: bold 1.7rem Georgia,serif} h2,summary{font-size:1rem;font-weight:bold}
section,details{margin:.75rem 0}header,form,.row{display:flex;gap:.5rem;align-items:center;flex-wrap:wrap}
header{justify-content:space-between}button,input,summary,label{min-height:2.75rem;font:inherit;padding:.55rem;cursor:pointer}
button,input{border-radius:.5rem;border:1px solid #35624d;max-width:100%}button{color:#164634;background:#ebf1df}
button:hover,button.primary{color:white;background:#235943}button:disabled{opacity:.65}
input{flex:1;min-width:0}input[type=checkbox]{min-height:auto;accent-color:#235943}
:focus-visible{outline:3px solid #854600;outline-offset:2px}
#history{height:clamp(10rem,34vh,25rem);overflow:auto;background:white;border:1px solid #c7caba;border-radius:.6rem;padding:.75rem}
article+article{border-top:1px solid #ddd}article button{background:none;border:none;text-decoration:underline}
article{padding:.25rem 0}fieldset{border:1px solid #c7caba;min-width:0}label{display:inline-block}
[hidden]{display:none!important}#warning{color:#9e2814;font-weight:bold}
</style>
<header><h1>Clockgrove</h1><span id="connection" role="status">Ready</span></header>
<form id="start" autocomplete="off"><input id="personal" type="password" autocomplete="off" placeholder="Personal token (optional)" aria-label="Personal token (optional)"><button class="primary">Start game</button></form>
<main hidden>
<h1 id="place"></h1><p id="facts"></p>
<section><h2>Transcript</h2>
<div id="history" tabindex="0" role="log" aria-label="Game transcript" aria-live="polite" aria-relevant="additions"></div>
<button id="more" class="primary" hidden></button>
<p id="warning" role="alert"></p><p id="notice" role="status"></p>
<form id="chat" autocomplete="off"><input id="words" aria-label="Message to chat" placeholder="Message to chat" required><button class="primary">Send</button></form>
</section>
<section><h2>Available actions</h2><div id="actions" class="row"></div></section>
<details><summary>View settings</summary>
<label><input type="checkbox" id="detail"> Longer answers</label>
<label><input type="checkbox" id="reader"> Screen reader mode</label>
<fieldset><legend>Mute categories</legend><div id="categories"></div></fieldset>
<fieldset><legend>Mute people here</legend><div id="people"></div></fieldset>
</details>
<p>Past events can be described again. Outcomes cannot be re-rolled.</p>
</main>`;

function get<T extends HTMLElement = HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}
const input = (id: string) => get<HTMLInputElement>(id);
const connection = get("connection"),
  notice = get("notice"),
  log = get("history"),
  marker = get("more");
const categories = ["Speech to me", "Nearby talk", "Ambient", "System"] as const;
type Category = (typeof categories)[number];
const muted = new Set<string>(),
  people = new Set<string>();
function mute(name: string, id: string, set: Set<string>) {
  const label = document.createElement("label");
  const box = document.createElement("input");
  box.type = "checkbox";
  box.value = id;
  box.checked = set.has(id);
  box.onchange = () => {
    if (box.checked) set.add(id);
    else set.delete(id);
  };
  label.append(box, " ", name);
  return label;
}
get("categories").append(...categories.map((name) => mute(name, name, muted)));
input("reader").onchange = () =>
  log.setAttribute("aria-relevant", input("reader").checked ? "additions text" : "additions");

// Keep a phone-sized history. Apply backpressure rather than dropping unread updates.
const limit = 200;
const pending: HTMLElement[] = [];
async function spaceForUpdate() {
  if (pending.length >= limit)
    await new Promise<void>((resolve) => {
      resume = resolve;
    });
}
let resume: (() => void) | undefined;
function append(...rows: HTMLElement[]) {
  // A single look can cross the limit. Only trim rows the player has already seen.
  while (log.childElementCount && log.childElementCount + rows.length > limit)
    log.firstElementChild?.remove();
  log.append(...rows);
  const first = rows[0]!;
  log.scrollTop +=
    first.getBoundingClientRect().top - log.getBoundingClientRect().top - log.clientTop;
}
marker.onclick = () => {
  append(...pending.splice(0));
  marker.hidden = true;
  log.focus();
  resume?.();
};
// Host updates replace the previous context. Keep a short window of unmuted messages.
const recent: string[] = [];
function publish(category: Category, brief: string, details: string, id?: string) {
  if (muted.has(category) || (id && people.has(id))) return;
  if (app) {
    recent.push(brief);
    if (recent.length > 20) recent.shift();
  }
  const row = document.createElement("article");
  const message = document.createElement("span");
  const toggle = document.createElement("button");
  let long = input("detail").checked;
  function describe() {
    message.textContent = long ? `${brief} ${details}` : brief;
    toggle.textContent = long ? "Shorter" : "Longer";
  }
  describe();
  toggle.onclick = () => {
    long = !long;
    describe();
  };
  row.append(message, " ", toggle);
  if (pending.length || Math.ceil(log.scrollTop + log.clientHeight) < log.scrollHeight) {
    pending.push(row);
    marker.hidden = false;
    marker.textContent = `${pending.length} new`;
  } else append(row);
}
function perceive(position: number, p: Perception) {
  const detail = `Journal event ${position} · ${p.kind === "speech" ? (p.speaker.kind === "inhabitant" ? "Speech to me" : "Nearby talk") : p.person.name}.`;
  if (p.kind === "speech") {
    publish(
      p.speaker.kind === "inhabitant" ? "Speech to me" : "Nearby talk",
      `${p.speaker.name}: ${p.text}`,
      detail,
      p.speaker.id,
    );
  } else publish("Ambient", p.text ?? `${p.person.name} ${p.kind}.`, detail, p.person.id);
}

class Refused extends Error {}
function check(status: number) {
  if (status >= 400 && status < 500 && status !== 408 && status !== 429) throw new Refused();
  if (status >= 400) throw Error();
}
const life = new AbortController();
const { signal } = life;
async function http(path: string, token?: string, body?: Action) {
  const headers = new Headers({ "content-type": "application/json" });
  if (token) headers.set("authorization", `Bearer ${token}`);
  const response = await fetch(`/v1/private-games${path}`, {
    method: body ? "POST" : "GET",
    headers,
    signal,
    redirect: "error",
    cache: "no-store",
    credentials: "omit",
    ...(body && { body: JSON.stringify(body) }),
  });
  check(response.status);
  return response.json();
}
function decode(result: { content: { type: string; text?: unknown }[]; isError?: boolean }) {
  const first = result.content[0];
  if (first?.type !== "text" || typeof first.text !== "string") throw Error();
  const data = JSON.parse(first.text);
  if (result.isError) {
    check(data.status);
    throw Error();
  }
  return data;
}
let started = false;
function play(start: Start, personal?: string) {
  const token = start.token ?? personal;
  if (!token || started) return;
  const gameId = start.answer.gameId;
  started = true;
  get("start").hidden = true;
  document.querySelector("main")!.hidden = false;
  get("chat").hidden = !app;
  if (start.opening) publish("System", start.opening, "Opening.");
  async function call(
    name: string,
    path: string,
    args: Record<string, unknown> = {},
    body?: Action,
  ) {
    if (!app) return http(`/${encodeURIComponent(gameId)}/${path}`, token, body);
    const result = await app.callServerTool(
      { name, arguments: { gameId, token, ...args } },
      { signal },
    );
    return decode(result);
  }
  let after = 0;
  let version = 0;
  let previous = "";
  let acting = false;
  let lastSounds = "";
  function hear({ turn, sounds, look }: Answer) {
    // Speech arrives through the feed. Sounds may be transient or repeated by the same turn’s look.
    const key = JSON.stringify([turn, sounds]);
    if (lastSounds === key) return;
    lastSounds = key;
    for (const sound of sounds ?? [])
      publish("Ambient", sound, `Turn ${turn} in ${look.name ?? "Unknown place"}.`);
  }
  async function act(action: Action) {
    if (acting || signal.aborted) return;
    if (pending.length >= limit) {
      notice.textContent = "Read the waiting updates before playing again.";
      return;
    }
    acting = true;
    notice.textContent = "Playing…";
    try {
      const answer: Answer = await call("view_act", "act", { action }, action);
      notice.textContent = answer.refusal?.reason ?? "";
      hear(answer);
      await refresh();
    } catch {
      notice.textContent =
        "Could not confirm that action. Check the current turn before acting again.";
    } finally {
      acting = false;
    }
  }
  function show({ answer, things, actions }: State) {
    const { turn, score, inventory, people: present, look, outcome } = answer;
    const place = look.name ?? "Unknown place";
    const facts = `Turn ${turn} · Score ${score} · Carrying: ${inventory.map((item) => item.name).join(", ") || "nothing"}`;
    get("place").textContent = place;
    get("facts").textContent = facts;
    get("warning").textContent = answer.refusal?.code === "confirm" ? answer.refusal.reason : "";
    const names = new Map([...things, ...present].map(({ id, name }) => [id, name]));
    get("people").replaceChildren(...present.map((p) => mute(p.name, p.id, people)));
    const controls = get("actions");
    const restoreFocus = controls.contains(document.activeElement);
    controls.replaceChildren(
      ...actions.map((action) => {
        const button = document.createElement("button");
        button.textContent = [
          action.kind,
          ...Object.entries(action)
            .filter(([key]) => key !== "kind")
            .map(([, id]) => names.get(id) ?? id),
        ].join(" ");
        button.value = JSON.stringify(action);
        button.onclick = () => void act(action);
        return button;
      }),
    );
    if (restoreFocus) (app ? input("words") : log).focus();
    const summary =
      answer.refusal?.reason ??
      (outcome === "won" ? "You have won." : outcome === "playing" ? place : outcome);
    const here = things.filter((t) => !t.carried).map((t) => t.name);
    publish(
      "System",
      `Turn ${turn} · ${summary}`,
      [look.description, here.length ? `Here: ${here.join(", ")}.` : "", facts].join(" "),
    );
    hear(answer);
  }
  let sent = "";
  async function refresh() {
    const request = ++version;
    const state: State = await call("view_state", "look");
    if (request !== version || signal.aborted) return;
    const projection = JSON.stringify(state);
    if (projection !== previous) {
      show(state);
      previous = projection;
    }
    if (!app) return;
    const context = JSON.stringify({ ...state, recent });
    if (context !== sent) {
      try {
        await app.updateModelContext({ content: [{ type: "text", text: context }] }, { signal });
        sent = context;
      } catch {
        notice.textContent = "The chat host could not receive the latest view.";
      }
    }
  }
  async function follow() {
    let reconnect = true;
    while (!signal.aborted) {
      try {
        if (reconnect) {
          await spaceForUpdate();
          if (signal.aborted) return;
          await refresh();
        }
        connection.textContent = "Live";
        // A host move may produce no perception. Recheck the look every two seconds.
        const waitMs = 2000;
        const page: { perceptions: { position: number; perception: Perception }[] } = await call(
          "view_perceptions",
          `perceptions?after=${after}&waitMs=${waitMs}`,
          { after, waitMs },
        );
        for (const event of page.perceptions) {
          await spaceForUpdate();
          if (signal.aborted) return;
          perceive(event.position, event.perception);
          after = event.position;
        }
        await spaceForUpdate();
        if (signal.aborted) return;
        await refresh();
        reconnect = false;
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof Refused) {
          connection.textContent = "Game unavailable. Start a new session.";
          life.abort();
          return;
        }
        connection.textContent = "Disconnected · reconnecting…";
        reconnect = true;
        // Space failed reads by one second to avoid spinning while offline.
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }
  void follow();
}
function stop() {
  life.abort();
  resume?.();
}
window.addEventListener("pagehide", stop);
if (app) {
  get("start").hidden = true;
  connection.textContent = "Connecting…";
  app.onteardown = async () => {
    stop();
    return {};
  };
  app.ontoolresult = (result) => {
    try {
      play(decode(result));
    } catch {
      connection.textContent = "Game unavailable.";
    }
  };
  void app.connect().catch(() => {
    connection.textContent = "Chat unavailable.";
  });
  get("chat").onsubmit = async (event) => {
    event.preventDefault();
    const words = input("words");
    const text = words.value;
    words.focus();
    if (!text.trim()) return;
    try {
      const result = await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
      if (result.isError) throw Error();
      if (words.value === text) words.value = "";
      notice.textContent = "";
    } catch {
      notice.textContent = "Message not sent.";
    }
  };
} else {
  get("start").onsubmit = async (event) => {
    event.preventDefault();
    const button = get("start").querySelector("button")!;
    button.disabled = true;
    const token = input("personal").value.trim();
    input("personal").value = "";
    try {
      play(await http("", token, {}), token);
    } catch {
      connection.textContent = "Could not start. Check your connection and credentials.";
    } finally {
      button.disabled = false;
    }
  };
}
