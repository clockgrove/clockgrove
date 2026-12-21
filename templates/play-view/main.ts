import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { guestAct, mountPlayView } from "./index.js";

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
  const start = read(await client.callTool({ name: "start_game", arguments: {} }));
  const { gameId, token } = start;
  document.querySelector<HTMLElement>("#opening")!.textContent = start.opening ?? "";
  scene.textContent = start.answer.look.description;
  const act = guestAct(client, start);
  let result = await mountPlayView(choices, start, act);
  while (result) {
    const answer = read(result);
    const won = answer.outcome === "won";
    scene.textContent = [
      answer.observation,
      answer.refusal?.reason,
      ...answer.sounds,
      answer.look.description,
      won && "You have won.",
    ]
      .filter(Boolean)
      .join("\n");
    if (won) return;
    const view = read(await client.callTool({ name: "look", arguments: { gameId, token } }));
    result = await mountPlayView(
      choices,
      {
        howTo: "What would you like to do next?",
        suggestions: view.actions,
        answer: view.answer,
      },
      act,
    );
  }
}

play()
  .catch(() => {
    scene.textContent = "The world could not answer. Please reload to start a new game.";
  })
  .finally(() => client.close());
