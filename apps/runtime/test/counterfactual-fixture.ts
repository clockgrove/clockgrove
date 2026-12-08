import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect } from "vitest";
import { MEMBER } from "./policy-wake-fixture.js";
import type { NativeWorldOwner } from "./world-owner/native-harness.js";

export async function readCounterfactualOverMcp(
  owner: NativeWorldOwner,
  request: Record<string, unknown>,
) {
  const client = new Client(
    { name: "preview-author", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("https://runtime.example.test/mcp"), {
        authProvider: { token: () => owner.token(MEMBER) },
        fetch: (url, init) => owner.fetch(new Request(url, init)),
      }),
    );
    const result = await client.callTool({
      name: "decision_counterfactual",
      arguments: request,
    });
    expect(result.isError).not.toBe(true);
    const answer = JSON.parse((result.content as { text: string }[])[0]!.text);
    return { status: answer.status, body: answer.value };
  } finally {
    await client.close();
  }
}
