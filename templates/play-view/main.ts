import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { guestAct, mountPlayView, sceneText } from "./index.js";

const scene = document.querySelector<HTMLElement>("#scene")!;
const choices = document.querySelector<HTMLElement>("#choices")!;
const client = new Client({ name: "play-view", version: "1.0.0" });

function read(result: Awaited<ReturnType<typeof client.callTool>>) {
  const block = result.content[0];
  if (result.isError || block?.type !== "text") throw new Error("Guest tool failed");
  return JSON.parse(block.text);
}

async function play() {
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", location.origin)));
  let view = read(await client.callTool({ name: "play_start", arguments: {} }));
  let token = view.token;
  document.querySelector<HTMLElement>("#opening")!.textContent = view.howTo ?? "";
  scene.textContent = sceneText(view);
  while (true) {
    const result = await mountPlayView(choices, view, guestAct(client, token));
    if (!result) return;
    const answer = read(result);
    token = answer.token ?? token;
    view = read(await client.callTool({ name: "play_look", arguments: { token } }));
    scene.textContent = sceneText(view, answer.outcome);
  }
}

play()
  .catch(() => {
    scene.textContent = "The world could not answer. Please reload to start a new world.";
  })
  .finally(() => client.close());
