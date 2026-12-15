import { resolve4, resolve6 } from "node:dns/promises";
import { isPublicMcpAddress, type McpNetworkPort, McpRefusal } from "@clockgrove/application";

const fixture = new URL("https://mcp-staging.clockgrove.dev");

export function mcpStrictlyPublic(): boolean {
  const platform = globalThis as typeof globalThis & {
    Cloudflare?: { compatibilityFlags?: { global_fetch_strictly_public?: boolean } };
  };
  return platform.Cloudflare?.compatibilityFlags?.global_fetch_strictly_public === true;
}

async function addresses(resolve: (name: string) => Promise<string[]>) {
  try {
    return await resolve(fixture.hostname);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENODATA") return [];
    throw error;
  }
}

// Only the deployment-owned custom domain is eligible. Workers performs the final public
// routing check at connect time. Do not forward cf options, origin overrides or a Host header.
const network: McpNetworkPort = Object.freeze({
  async resolve(hostname: string) {
    if (hostname !== fixture.hostname || !mcpStrictlyPublic()) return [];
    return (await Promise.all([addresses(resolve4), addresses(resolve6)])).flat();
  },
  async request(url: string, init: RequestInit, admitted: readonly string[]) {
    const target = new URL(url);
    if (
      !mcpStrictlyPublic() ||
      target.origin !== fixture.origin ||
      !admitted.length ||
      !admitted.every(isPublicMcpAddress)
    )
      throw new McpRefusal("private_or_unresolved_target");
    const headers = new Headers(init.headers);
    headers.delete("host");
    return fetch(target, {
      method: init.method ?? "GET",
      headers,
      body: init.body ?? null,
      signal: init.signal ?? null,
      redirect: "manual",
    });
  },
});

export function hostedMcpNetwork(environment: string | undefined): McpNetworkPort | undefined {
  return environment === "staging" && mcpStrictlyPublic() ? network : undefined;
}
