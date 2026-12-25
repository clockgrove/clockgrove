// The app's whole script: it takes the player's own gameId and token from the tool call it is shown
// for, and asks the world where they are through the chat app that shows it.
import { App } from "@modelcontextprotocol/ext-apps";

// The page's own; the repository compiles without the browser's types.
declare const document: { title: string };

const app = new App({ name: "where-am-i", version: "1.2.0" }, {}, { autoResize: false });
app.ontoolinput = async ({ arguments: player }) => {
  const { isError, content } = await app.callServerTool({ name: "view_state", arguments: player });
  const [block] = content;
  const answer = block?.type === "text" ? JSON.parse(block.text) : {};
  document.title = isError ? `Refused: ${answer.error}` : `You are in ${answer.place.name}`;
};
await app.connect();
