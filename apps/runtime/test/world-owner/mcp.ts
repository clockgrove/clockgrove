import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { it } from "vitest";
import {
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
} from "./native-harness.js";

/** Registers the subprocess that owns this file's world and returns its child-case registrar. */
export function nativeMcpCases(
  file: string,
  pack = "fixture/reference",
  options?: Parameters<typeof runNativeWorldOwnerProcess>[2],
): ReturnType<typeof it.skipIf> {
  const child = isNativeWorldOwnerChild();
  it.skipIf(child)(
    "runs the native World MCP fixture",
    () => runNativeWorldOwnerProcess(file, pack, options),
    240_000,
  );
  return it.skipIf(!child);
}

/** Records the actual application routes reached through the native fixture. */
export function nativeMcpApplication(owner: NativeWorldOwner) {
  const paths: string[] = [];
  return {
    paths,
    async fetch(request: Request): Promise<Response> {
      const path = new URL(request.url).pathname;
      paths.push(path);
      const response = await owner.request(
        path,
        await request.json(),
        request.headers.get("authorization")!.slice("Bearer ".length),
      );
      return Response.json(response.body, { status: response.status });
    },
  };
}

/** An SDK client with the fixture's token source and its in-process HTTP exchange. */
export function nativeMcpClient(
  name: string,
  token: () => Promise<string>,
  exchange: (request: Request) => Promise<Response>,
  { version = "1.0.0", url = "https://world-mcp.internal/mcp" } = {},
) {
  const client = new Client(
    { name, version },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    authProvider: { token },
    fetch: (url, init) => exchange(new Request(url, init)),
  });
  async function call(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    return {
      error: result.isError === true,
      value: JSON.parse((result.content as { text: string }[])[0]!.text),
    };
  }
  const value = async (name: string, args: Record<string, unknown>) =>
    (await call(name, args)).value;
  return { client, connect: () => client.connect(transport), call, value };
}
