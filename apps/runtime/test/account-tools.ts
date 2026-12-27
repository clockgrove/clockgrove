import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { onTestFinished } from "vitest";
import { eventClient } from "./guest-shared-world.js";
import type { Body } from "./lighthouse-world.js";

export async function member(origin: string, credential: string) {
  const { client } = eventClient("member");
  onTestFinished(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL(origin + "/mcp"), {
      requestInit: { headers: { authorization: "Bearer " + credential } },
    }),
  );
  return async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const [first, ...blocks] = result.content as { text: string }[];
    const value = JSON.parse(first!.text) as Body;
    return { ...value, blocks } as Body;
  };
}
