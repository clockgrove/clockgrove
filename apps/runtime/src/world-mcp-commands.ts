import { decodeCanonicalNode } from "@clockgrove/application";
import type { PrincipalId } from "@clockgrove/contracts";
import { PERSONAL_DETAILS_HEADER } from "./personal-details.js";
import { SENSITIVE_TEXT_CODE, SENSITIVE_TEXT_STATUS } from "./sensitive-text.js";
import type { NewsCall } from "./visitor-news.js";
import type { VisitorLeaseOwner } from "./visitor-webhooks.js";
import { decodeWorldCommandInput } from "./world-commands.js";
import {
  WORLD_MCP_READ_MAX_ARGUMENT_BYTES,
  type WorldMcpReadApplication,
} from "./world-mcp-reads.js";

export interface WorldMcpApplication extends WorldMcpReadApplication {
  readonly play?: import("./member-play.js").MemberPlay | undefined;
  readonly owner?: PrincipalId;
  manageWebhook?(request: Request, principalId: PrincipalId): Promise<Response>;
  readonly visitorLeaseOwner?: (id: string) => VisitorLeaseOwner;
  readonly retainWebhookLease?: (work: Promise<unknown>) => void;
  /** Seals the address a visitor's storyteller registers for news; absent, none can. */
  readonly newsKeys?: NewsCall["keys"];
  /** Bound by the endpoint to this request's verified credential client, never MCP client metadata. */
  submitCommand?(request: Request): Promise<Response>;
}

export async function submitWorldMcpCommand(
  application: WorldMcpApplication,
  args: unknown,
  credential: string,
) {
  let body: string;
  // A resend after a personal-details answer carries its ticket beside the command, as a header.
  const { personalDetailsTicket: ticket, ...command } = (
    typeof args === "object" && args !== null ? args : {}
  ) as { personalDetailsTicket?: unknown };
  try {
    if (ticket !== undefined && (typeof ticket !== "string" || !/^[\w.-]+$/u.test(ticket)))
      throw new Error("invalid ticket");
    decodeWorldCommandInput(command);
    body = JSON.stringify(command);
    if (new TextEncoder().encode(body).byteLength > WORLD_MCP_READ_MAX_ARGUMENT_BYTES)
      throw new Error("arguments exceed limit");
    decodeWorldCommandInput(JSON.parse(body));
  } catch {
    return { ok: false, status: 400, code: "invalid_tool_input" } as const;
  }
  if (typeof credential !== "string" || !/^\S+$/u.test(credential))
    return { ok: false, status: 401, code: "authentication_refused" } as const;
  if (!application.submitCommand)
    return { ok: false, status: 503, code: "command_unavailable" } as const;
  try {
    const response = await application.submitCommand(
      new Request("https://world-mcp.internal/v1/runtime/commands", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${credential}`,
          ...(ticket === undefined ? {} : { [PERSONAL_DETAILS_HEADER]: ticket }),
        },
        body,
      }),
    );
    if ([200, 403, 409].includes(response.status)) {
      const value: unknown = await response.json();
      try {
        const receipt = decodeCanonicalNode(value) as { commandId?: unknown; outcome?: unknown };
        if (
          typeof receipt.commandId === "string" &&
          ["committed", "rejected"].includes(String(receipt.outcome))
        )
          return { ok: true, status: response.status, value } as const;
      } catch {
        // Only ordinary canonical receipts cross this boundary; other errors use fixed categories.
      }
    }
    const status = response.status;
    if (status === SENSITIVE_TEXT_STATUS || status === 503) {
      const value: unknown = await response.json().catch(() => undefined);
      const { error, category, outcome, kinds, reason, confirmation, correction } = (value ??
        {}) as Record<string, unknown>;
      if (error === SENSITIVE_TEXT_CODE && typeof category === "string")
        return { ok: false, status, code: SENSITIVE_TEXT_CODE, category } as const;
      // Held for personal details: the same command sent again with `personalDetailsTicket` set to
      // the confirmation, or to the correction of a wrong refusal, goes ahead.
      if ((error === "personal-details" || error === "abuse") && typeof correction === "string")
        return {
          ok: false,
          status,
          code: error,
          outcome,
          kinds,
          reason,
          ...(typeof confirmation === "string" && { confirmation }),
          correction,
        } as const;
      if (error === "personal-details-unavailable")
        return { ok: false, status, code: "personal-details-unavailable", reason } as const;
    }
    return {
      ok: false,
      status,
      code:
        status === 401
          ? "authentication_refused"
          : status === 403
            ? "authorization_refused"
            : status === 429
              ? "command_rate_limited"
              : status >= 500
                ? "command_unavailable"
                : "command_refused",
    } as const;
  } catch {
    return { ok: false, status: 503, code: "command_unavailable" } as const;
  }
}
