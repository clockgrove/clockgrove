import { AuthenticationRefusedError } from "@clockgrove/application";
import { isGuestCredentialPrincipal } from "./guest-shared.js";
import { SharedRefusal } from "./guest-tools/accepted.js";
import { placeTools, placeVisitor } from "./guest-tools/registry.js";
import { type Fields, message } from "./guest-tools/schema.js";
import { sharedPlay } from "./guest-tools/shared-play.js";
import { type MemberPlay, memberPlay } from "./member-play.js";
import { admissionChecks } from "./play-caller.js";
import { identifyPlayTool, playAnswer, playRefusal } from "./play-metrics.js";
import { bearerOf } from "./request-admission.js";
import { BodyTooLargeError, readBoundedJson } from "./routes/requests.js";
import {
  authenticationRefusalBody,
  authenticationRefusalStatus,
  type TrustedRuntimeRequestAuthenticator,
} from "./trusted-composition.js";
import { WORLD_MCP_READ_MAX_ARGUMENT_BYTES } from "./world-mcp-reads.js";

function refusal(body: Fields) {
  const status =
    typeof body.status === "number" && body.status >= 400 && body.status < 600 ? body.status : 400;
  playRefusal(status, body);
  return Response.json(body, { status });
}

/** The app and MCP dispatch the same validated arguments to the same place. */
export async function appTurn(
  request: Request,
  connect: (member: boolean) => MemberPlay | undefined,
  authenticator: TrustedRuntimeRequestAuthenticator,
): Promise<Response> {
  const checks = admissionChecks();
  if (!checks) throw new Error("Missing play exchange");
  const invalid = () => refusal({ error: "invalid_tool_input" });
  let args: Fields | undefined;
  try {
    args = message(await readBoundedJson(request, WORLD_MCP_READ_MAX_ARGUMENT_BYTES));
  } catch (error) {
    if (error instanceof BodyTooLargeError)
      return refusal({ status: 413, error: "body_too_large" });
    return invalid();
  }
  const act = !!args && ("words" in args || "action" in args || "retry" in args);
  const name = act ? "play_act" : "play_look";
  if (args) identifyPlayTool(name, args);
  const credential = bearerOf(request);
  if (!credential) return refusal({ status: 401, error: "authentication_refused" });
  if (!args) return invalid();
  const member = "token" in args;
  if (!member) args.token = credential;
  if (typeof args.token !== "string") return invalid();
  const input = placeTools.get(name)?.input;
  if (!input || (await input["~standard"].validate(args)).issues) return invalid();
  const origin = new URL(request.url).origin;
  const port = connect(member);
  if (!port?.visit) return refusal({ status: 503, error: "play_unavailable" });
  try {
    checks.app = { member, act, token: args.token };
    const { principalId } = await authenticator.authenticatePrincipal(request);
    if (member === isGuestCredentialPrincipal(principalId))
      return refusal({ status: 403, error: "authorization_refused" });
    const player = member ? memberPlay(port, principalId, credential, origin) : undefined;
    const visit = placeVisitor(
      port.visit,
      player?.shared ?? sharedPlay(port, origin, 0),
      origin,
      player && { credential, subject: player.member.subject },
    );
    const result = playAnswer(await visit!(name, args));
    if (result.isError && result.content[0]?.type === "text")
      return refusal(JSON.parse(result.content[0].text));
    if (result.structuredContent)
      return Response.json({ ...result.structuredContent, content: result.content.slice(1) });
  } catch (error) {
    if (error instanceof SharedRefusal) return refusal(error.body);
    if (error instanceof AuthenticationRefusedError)
      return Response.json(authenticationRefusalBody(error), {
        status: authenticationRefusalStatus(error),
      });
  }
  return refusal({ status: 503, error: "play_unavailable" });
}
