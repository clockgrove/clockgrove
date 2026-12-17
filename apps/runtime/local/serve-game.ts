import type { PrivateGameDefinition } from "@clockgrove/simulator";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createTextGameMcpServer } from "./text-game-mcp.js";

export async function serveGame(definition: PrivateGameDefinition) {
  const server = createTextGameMcpServer(definition);
  await server.connect(new StdioServerTransport());
}
