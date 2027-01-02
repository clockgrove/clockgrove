import { resolve4, resolve6 } from "node:dns/promises";
import { isPublicMcpAddress, type McpNetworkPort, McpRefusal } from "@clockgrove/application";

const fixture = new URL("https://mcp-staging.clockgrove.dev");

async function addresses(resolve: (name: string) => Promise<string[]>) {
  try {
    return await resolve(fixture.hostname);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENODATA") return [];
    throw error;
  }
}

const publicChecks = new WeakMap<McpNetworkPort, () => boolean>();

export function isHostedMcpNetwork(
  environment: string | undefined,
  network: McpNetworkPort,
): boolean {
  return environment === "staging" && publicChecks.get(network)?.() === true;
}

export function createHostedMcpNetwork(mcpStrictlyPublic: () => boolean): McpNetworkPort {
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
  publicChecks.set(network, mcpStrictlyPublic);
  return network;
}
