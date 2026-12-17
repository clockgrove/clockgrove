import {
  createPrivateGameWorld,
  type GameAction,
  type PrivateGameDefinition,
} from "@clockgrove/simulator";
import { fromJsonSchema, type JsonSchemaType, McpServer } from "@modelcontextprotocol/server";

function fields(properties: Record<string, JsonSchemaType>): JsonSchemaType {
  return {
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}

const id = { type: "string", minLength: 1, pattern: "^\\S(?:[\\s\\S]*\\S)?$" } as const;
const action = {
  oneOf: [
    fields({ kind: { const: "move" }, exit: { type: "string", minLength: 1 } }),
    fields({ kind: { enum: ["listen", "touch"] } }),
    fields({ kind: { enum: ["light", "extinguish"] }, target: id }),
    fields({ kind: { enum: ["pickup", "drop"] }, objectId: id }),
    fields({
      kind: { const: "use" },
      toolId: id,
      targetId: id,
      use: { enum: ["strike", "pry", "open", "consume"] },
    }),
  ],
};

function answer(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

/** Connect a fresh server per visitor. A game id only selects among this connection's games. */
export function createTextGameMcpServer(definition: PrivateGameDefinition) {
  const server = new McpServer({ name: "clockgrove-text-game", version: "1.0.0" });
  const issuer = {
    issue: () => ({ gameId: crypto.randomUUID(), guestId: crypto.randomUUID() }),
  };
  const world = createPrivateGameWorld(definition, issuer);
  type Game = ReturnType<typeof world.start>;
  const games = new Map<string, Game>();
  server.server.onclose = () => games.clear();

  server.registerTool(
    "start_game",
    {
      description: "Start a new private game as a guest.",
      inputSchema: fromJsonSchema(fields({})),
    },
    async () => {
      const game = world.start(issuer);
      const initial = game.read();
      games.set(initial.gameId, game);
      return answer(initial);
    },
  );

  function withGame(gameId: string, run: (game: Game) => unknown) {
    const game = games.get(gameId);
    return game ? answer(run(game)) : { ...answer({ error: "unknown-game" }), isError: true };
  }

  function register(name: string, description: string, run: (game: Game) => unknown) {
    server.registerTool(
      name,
      { description, inputSchema: fromJsonSchema<{ gameId: string }>(fields({ gameId: id })) },
      async ({ gameId }) => withGame(gameId, run),
    );
  }

  register("read_game", "Look around and check inventory, score and outcome.", (game) =>
    game.read(),
  );
  register("why_score", "Explain each active point and its cause.", (game) => game.why());
  register("why_sounds", "Explain each active sound change and the act that caused it.", (game) =>
    game.whySounds(),
  );
  register("undo", "Undo the last action, even after winning.", (game) => game.undo());
  register("start_over", "Return this game to its initial turn.", (game) => game.startOver());
  server.registerTool(
    "act",
    {
      description: "Move, listen, touch, pick up, drop, use, light or extinguish an object.",
      inputSchema: fromJsonSchema<{ gameId: string; action: GameAction }>(
        fields({ gameId: id, action }),
      ),
    },
    async ({ gameId, action }) => withGame(gameId, (game) => game.act(action)),
  );
  return server;
}
