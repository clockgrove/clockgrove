import { fixtureHandler } from "./mcp-fixture.js";

export default {
  fetch(request: Request, env: { readonly MCP_FIXTURE_ORIGIN: string }): Promise<Response> {
    return fixtureHandler(env.MCP_FIXTURE_ORIGIN)(request);
  },
};
