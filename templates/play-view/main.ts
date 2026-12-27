import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  guestAct,
  mountPlayView,
  openPlayView,
  outcomeText,
  perceptionText,
  rememberGuest,
  sceneText,
} from "./index.js";

const scene = document.querySelector<HTMLElement>("#scene")!;
const choices = document.querySelector<HTMLElement>("#choices")!;
const client = new Client({ name: "play-view", version: "1.0.0" });

function read(result: Awaited<ReturnType<typeof client.callTool>>) {
  const block = result.content[0];
  if (result.isError || block?.type !== "text") throw new Error("Guest tool failed");
  return JSON.parse(block.text);
}

async function retryAct(token: string, retry: string) {
  if (!retry) throw new Error("Missing pending command");
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Retry pending action";
  choices.replaceChildren(button);
  await new Promise<void>((resolve) => {
    button.addEventListener("click", () => resolve(), { once: true });
  });
  choices.replaceChildren();
  return client.callTool({ name: "play_act", arguments: { token, retry } });
}

async function play() {
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", location.origin)));
  let view = await openPlayView(client, read);
  let token = view.token;
  document.querySelector<HTMLElement>("#opening")!.textContent = view.howTo ?? "";
  scene.textContent = sceneText(view);
  while (true) {
    const result = await mountPlayView(choices, view, guestAct(client, token));
    if (!result) return;
    let answer = read(result);
    while (answer.outcome?.status === "pending") {
      scene.textContent = "The world has not confirmed your action yet.";
      answer = read(await retryAct(token, answer.outcome.retry));
    }
    const news = [outcomeText(answer.outcome), perceptionText(answer)].filter(Boolean).join("\n");
    scene.textContent = news;
    if (answer.token) {
      token = answer.token;
      rememberGuest(token);
    }
    view = read(await client.callTool({ name: "play_look", arguments: { token } }));
    scene.textContent = [news, sceneText(view)].filter(Boolean).join("\n");
  }
}

play()
  .catch(() => {
    scene.append("\nThe world could not answer. Please reload to try again.");
  })
  .finally(() => client.close());
