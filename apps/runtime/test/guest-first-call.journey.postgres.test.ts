// test-tier: 1
// test-seconds: 10
// test-claim: Guest MCP instructions and tool descriptions lead to a successful first call under each entry policy.
// test-reason: The installed pack, MCP discovery and visitor admission cross the Worker and PostgreSQL.
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { eventClient, guestWorlds } from "./guest-shared-world.js";

it.for([
  { mode: "private", sharedGuests: false, first: "play_start" },
  { mode: "shared", sharedGuests: true, first: "play_join" },
])(
  "offers $mode first and admits a new guest",
  async ({ mode, sharedGuests, first }, { onTestFinished }) => {
    const start = await guestWorlds(onTestFinished);
    const { instructions, client, call, world } = await start(mode, true, undefined, {
      policy: { sharedGuests, privateGuests: true },
    });
    const tool = instructions?.match(/\bplay_\w+/u)?.[0];
    expect(tool).toBe(first);
    const answer = await call(tool!);
    expect(answer.error, answer.text).toBe(false);
    expect(answer.value.token).toBeTruthy();

    const { tools } = await client.listTools();
    const description = (name: string) => tools.find((item) => item.name === name)?.description;
    if (sharedGuests) {
      expect(description("play_join")).toContain("shared world");
      expect(description("play_start")).toContain("player's own");
    } else {
      expect(instructions).toContain(
        "Use play_join only with an invitation or to return to the player's own world",
      );
      expect(instructions).not.toContain("guests-not-shared");
      expect(description("play_start")).toMatch(/^Call this first/u);
      expect(description("play_join")).toMatch(
        /^Use only with an invitation or to return to the player's own world/u,
      );
      expect(description("play_join")).not.toContain("with neither");

      const { client: program } = eventClient("storyteller");
      onTestFinished(() => program.close());
      await program.connect(
        new StreamableHTTPClientTransport(new URL("/mcp", world.origin), {
          requestInit: { headers: { "Clockgrove-Program": world.owner.credential } },
        }),
      );
      const guidance = program.getInstructions();
      expect(guidance).toContain(
        "To return, pass the same guest and the chosen worldName to play_join.",
      );
      expect(guidance).not.toContain("either finds them again");
    }
  },
);
