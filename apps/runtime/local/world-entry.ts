// The Worker entry of the local world behind `pnpm dev:world` (issue 670): the production entry with
// the remote MCP installation operator composed, as the trusted local composition of
// docs/protocols/mcp.md describes. The operator keeps its credentials in the isolated
// `clockgrove_mcp_secrets` connection under a per-run key and reaches only the deterministic fixture
// server (./mcp-fixture.ts). Hosted activation stays refused: the operator composes only under
// PROVIDER_ENVIRONMENT=local.
import worker, {
  composeRuntime,
  injectRuntimeComposition,
  McpOperatorDO as ProductionMcpOperatorDO,
  type RuntimeEnvironment,
} from "../src/cloudflare-entry.js";
import { mcpFixtureNetwork, mcpFixtureOAuthClient } from "./mcp-fixture.js";

export * from "../src/cloudflare-entry.js";

type LocalEnvironment = RuntimeEnvironment & {
  /** A direct connection under the `clockgrove_mcp_secrets` role; never the runtime's Hyperdrive. */
  readonly MCP_SECRET_DATABASE_URL: string;
  /** The per-run AES-256 credential key, base64url. */
  readonly MCP_CREDENTIAL_KEY: string;
};

/**
 * Decision: a test world needs a handful of installations; each retained installation holds one
 * secret-provider PostgreSQL session, well within the disposable cluster's 100 connections.
 */
const MAX_INSTALLATIONS = 8;

/**
 * The origin of the fixture's OAuth redirect when the world binds no AUTH_ORIGIN (issue 669: the
 * local world signs no one in). An https origin nothing local serves; no browser follows it.
 */
const LOCAL_CALLBACK_ORIGIN = "https://localhost";

let composed: Promise<void> | undefined;
function compose(env: LocalEnvironment): Promise<void> {
  composed ??= crypto.subtle
    .importKey("raw", Buffer.from(env.MCP_CREDENTIAL_KEY, "base64url"), "AES-GCM", false, [
      "encrypt",
      "decrypt",
    ])
    .then((key) => {
      const supplied = composeRuntime(env);
      injectRuntimeComposition(() => ({
        ...supplied,
        mcpConfiguration: {
          secretDatabaseUrl: env.MCP_SECRET_DATABASE_URL,
          credentialKeyring: { activeVersion: "local-run", keys: new Map([["local-run", key]]) },
          network: mcpFixtureNetwork,
          oauthClient: mcpFixtureOAuthClient(env.AUTH_ORIGIN ?? LOCAL_CALLBACK_ORIGIN),
          maxInstallations: MAX_INSTALLATIONS,
        },
      }));
    });
  return composed;
}

export class McpOperatorDO extends ProductionMcpOperatorDO {
  declare protected env: LocalEnvironment;
  override async execute(...args: Parameters<ProductionMcpOperatorDO["execute"]>) {
    await compose(this.env);
    return super.execute(...args);
  }
}

export default {
  ...worker,
  async fetch(request: Request, env: LocalEnvironment): Promise<Response> {
    await compose(env);
    return worker.fetch(request, env);
  },
};
