import { fixtureHandler } from "./mcp-fixture.js";

export default {
  fetch(
    request: Request & { readonly cf?: { readonly colo?: string } },
    env: { readonly MCP_FIXTURE_ORIGIN: string },
  ): Promise<Response> {
    return fixtureHandler(env.MCP_FIXTURE_ORIGIN, request.cf?.colo)(request);
  },
};
