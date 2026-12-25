import {
  AuthenticationRefusedError,
  type WorldMcpAdmission,
  WorldMcpAdmissionRefusedError,
} from "@clockgrove/application";
import type { PrincipalId } from "@clockgrove/contracts";
import { isGuestPrincipal } from "./guest-shared.js";
import { type McpExchange, readMcpExchange } from "./mcp-file.js";
import type { WorldMcpApplication } from "./world-mcp-commands.js";
import { memberFileTools } from "./world-mcp-media.js";
import {
  handleWorldMcpRequest,
  runsTool,
  WORLD_MCP_MAX_REQUEST_BYTES,
} from "./world-mcp-server.js";

function refusal(status: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message } }, { status });
}

function admissionFailure(error: unknown): Response {
  if (error instanceof AuthenticationRefusedError) return refusal(401, "authentication_refused");
  if (error instanceof WorldMcpAdmissionRefusedError)
    return refusal(error.code === "mcp_rate_limited" ? 429 : 503, error.code);
  return refusal(503, "mcp_admission_unavailable");
}

/** Internal only: public routing first verifies the bearer token with the trusted issuers. */
export async function handleAdmittedWorldMcpRequest(
  application: WorldMcpApplication,
  admission: WorldMcpAdmission,
  request: Request,
  clientOrigins?: ReadonlySet<string>,
): Promise<Response> {
  try {
    const credential =
      /^Bearer (\S+)$/u.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
    const principalId = await admission.begin(credential);
    if (application.owner !== undefined && principalId !== application.owner)
      return refusal(403, "authorization_refused");
    // Before the body: a file in it is sent as it is read, and only a POST runs a tool.
    if (request.method !== "POST") {
      await admission.chargeBody(principalId, 0);
      return refusal(405, "method_refused");
    }
    let body: McpExchange | Response = { text: "", byteLength: 0 };
    let invalidBody = false;
    let charged = false;
    try {
      body = await readMcpExchange(request, WORLD_MCP_MAX_REQUEST_BYTES, {
        ...memberFileTools(application, credential, async () => {
          // A file's exchange takes the most an exchange can, before any of the file is read.
          charged = true;
          await admission.chargeBody(principalId, WORLD_MCP_MAX_REQUEST_BYTES);
        }),
        runs: (...tried) => runsTool(request, ...tried),
      });
    } catch (error) {
      if (error instanceof WorldMcpAdmissionRefusedError) throw error;
      invalidBody = true;
    }
    // Oversized/invalid encodings consume the maximum body-work reservation before refusing.
    if (!charged)
      await admission.chargeBody(
        principalId,
        invalidBody || body instanceof Response ? WORLD_MCP_MAX_REQUEST_BYTES : body.byteLength,
      );
    if (body instanceof Response) return body;
    if (invalidBody) return refusal(413, "invalid_request_body");
    const admitted = admitWorldMcpGames(application, admission, credential, principalId);
    return await handleWorldMcpRequest(
      admitted,
      new Request(request.url, {
        method: "POST",
        headers: request.headers,
        body: body.text,
        signal: request.signal,
      }),
      isGuestPrincipal(principalId) ? undefined : { principalId, clientOrigins },
      body.sent,
    );
  } catch (error) {
    return admissionFailure(error);
  }
}

export function admitWorldMcpGames(
  application: WorldMcpApplication,
  admission: WorldMcpAdmission,
  credential: string,
  principalId: PrincipalId,
): WorldMcpApplication {
  const { games } = application;
  return games
    ? {
        ...application,
        fetch: application.fetch.bind(application),
        ...(application.submitCommand && {
          submitCommand: application.submitCommand.bind(application),
        }),
        games: {
          async fetch(input) {
            // One subscription can make many owner list reads after the initial exchange.
            if (input.method === "GET" && new URL(input.url).pathname === "/v1/private-games") {
              try {
                if ((await admission.begin(credential)) !== principalId)
                  return refusal(403, "authorization_refused");
              } catch (error) {
                return admissionFailure(error);
              }
            }
            return games.fetch(input);
          },
        },
      }
    : application;
}
