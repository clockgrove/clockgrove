import {
  AuthenticationRefusedError,
  type WorldMcpAdmission,
  WorldMcpAdmissionRefusedError,
} from "@clockgrove/application";
import { isGuestCredentialPrincipal } from "./guest-shared.js";
import { type McpExchange, readMcpExchange } from "./mcp-file.js";
import { memberPlay } from "./member-play.js";
import { admissionChecks } from "./play-caller.js";
import { authenticationRefusalBody, authenticationRefusalStatus } from "./trusted-composition.js";
import type { WorldMcpApplication } from "./world-mcp-commands.js";
import { memberFileTools } from "./world-mcp-media.js";
import { registerModerationTools, registerReportEvent } from "./world-mcp-moderation.js";
import {
  answerStatelessMcp,
  handleWorldMcpRequest,
  mcpBodyRefusal,
  runsTool,
  WORLD_MCP_MAX_REQUEST_BYTES,
} from "./world-mcp-server.js";
import { WorldEvents } from "./world-mcp-subscriptions.js";

function refusal(status: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message } }, { status });
}

function admissionFailure(error: unknown): Response {
  if (error instanceof AuthenticationRefusedError)
    return refusal(authenticationRefusalStatus(error), authenticationRefusalBody(error).error);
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
    const playOnly = application.owner !== undefined && principalId !== application.owner;
    const play =
      application.play && !isGuestCredentialPrincipal(principalId)
        ? memberPlay(application.play, principalId, credential, new URL(request.url).origin)
        : undefined;
    if (playOnly && !play) return refusal(403, "authorization_refused");
    // Only a POST runs a tool. File handling starts after exchange admission.
    if (request.method !== "POST") {
      await admission.chargeBody(principalId, 0);
      return refusal(405, "method_refused");
    }
    let body: McpExchange | Response;
    let charged = false;
    const chargeMaximum = async () => {
      if (charged) return;
      await admission.chargeBody(principalId, WORLD_MCP_MAX_REQUEST_BYTES);
      charged = true;
    };
    try {
      const checks = admissionChecks();
      const prefix = checks?.prefix;
      if (checks) delete checks.prefix;
      // Even an unfinished message owes the full charge once the prefix fills.
      if (prefix?.byteLength === WORLD_MCP_MAX_REQUEST_BYTES) await chargeMaximum();
      body = await readMcpExchange(
        request,
        WORLD_MCP_MAX_REQUEST_BYTES,
        {
          ...memberFileTools(application, credential, chargeMaximum, play?.shared, playOnly),
          runs: (...tried) => runsTool(request, ...tried),
        },
        prefix,
      );
    } catch (error) {
      if (error instanceof WorldMcpAdmissionRefusedError) throw error;
      body = mcpBodyRefusal(error);
    }
    // Oversized/invalid encodings consume the maximum body-work reservation before refusing.
    if (!charged)
      await admission.chargeBody(
        principalId,
        body instanceof Response ? WORLD_MCP_MAX_REQUEST_BYTES : body.byteLength,
      );
    if (body instanceof Response) return body;
    // An operator taking a turn has already passed the same admission as a player.
    // Dispatch only the player tools here, without opening the operator directory.
    const checks = admissionChecks();
    if (play && (playOnly || (checks?.placeTurn && checks.door?.play))) {
      const sent = body.sent;
      const features = await play.discover(body.text);
      return await answerStatelessMcp(
        request,
        body.text,
        (server, fail) => {
          play.register(server, fail, sent, features, true);
          registerModerationTools(server, application, credential, fail, false);
        },
        {
          name: "clockgrove-player",
          poll: true,
          events: () => {
            const events = new WorldEvents();
            registerReportEvent(events, application, () => credential);
            return events;
          },
          apps: application.play?.apps,
          instructions:
            "To keep playing as your guest, use_pass with the words from make_pass before joining as someone new. Otherwise use play_join or play_start, then pass the returned destination token to play here. Quote the opening before the first look.",
        },
      );
    }
    return await handleWorldMcpRequest(
      application,
      new Request(request.url, {
        method: "POST",
        headers: request.headers,
        body: body.text,
        signal: request.signal,
      }),
      isGuestCredentialPrincipal(principalId) ? undefined : { principalId, clientOrigins },
      body.sent,
    );
  } catch (error) {
    return admissionFailure(error);
  }
}
