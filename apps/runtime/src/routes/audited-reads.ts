import { BranchRefusedError, InspectorRateLimitedError } from "@clockgrove/application";
import { DocumentNotFoundError, ManifestNotFoundError } from "../cognition.js";
import { DecisionNotFoundError } from "../decision-cognition.js";
import { RuleFiringNotFoundError, RuleFiringReadDeadlineError } from "../rule-inspector.js";
import { RunNotFoundError } from "../runs.js";
import type { RuntimeScope } from "../types.js";
import { UsageSigningUnavailableError } from "../usage-webhooks.js";
import type { AuditedPort } from "../worker.js";
import type { GrantRight, RouteServer } from "./group.js";
import { failure, graphRefusal, jsonResponse, type RequestNote, refusal } from "./requests.js";

/**
 * Scoped reads under the causal chain's grant and audit. Missing run and firing IDs get
 * the same reply as IDs from another scope.
 */
export function runRead<I extends { readonly scope: RuntimeScope }, O>(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
  decode: (value: unknown) => I,
  port: AuditedPort<I, O> | undefined,
  maxBodyBytes?: number,
): Promise<Response> {
  return server.audited(request, note, {
    ...(maxBodyBytes === undefined ? {} : { maxBodyBytes }),
    decode,
    invalid: "invalid_inspection_request",
    port,
    right,
    // No command names this read: its request ID is its own.
    seed: () => crypto.randomUUID(),
    ids: (input) => ({ ...input.scope }),
    answer: (output) => {
      note.outcome = "read";
      return jsonResponse(output);
    },
    refuse: (error) => {
      if (error instanceof BranchRefusedError)
        return refusal(note, error.code, error.code === "timeline_missing" ? 404 : 409);
      if (error instanceof RunNotFoundError) return refusal(note, "run_not_found", 404);
      if (error instanceof RuleFiringNotFoundError)
        return refusal(note, "rule_firing_not_found", 404);
      if (
        error instanceof UsageSigningUnavailableError ||
        error instanceof RuleFiringReadDeadlineError
      )
        return failure(note, error, "inspector_unavailable", 503);
      if (error instanceof InspectorRateLimitedError)
        return refusal(note, "inspection_rate_limited", 429);
      return undefined;
    },
    unavailable: "inspector_unavailable",
    failed: ["inspection_failed", "causal_chain_inspection_failed"],
  });
}

/** An actor cognition read under the inspector's grant and audit. */
export function cognitionRead<I extends { readonly scope: RuntimeScope }, O>(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
  decode: (value: unknown) => I,
  port: AuditedPort<I, O> | undefined,
): Promise<Response> {
  return server.audited(request, note, {
    decode,
    invalid: "invalid_inspection_request",
    port,
    right,
    seed: () => crypto.randomUUID(),
    ids: (input) => ({ ...input.scope }),
    answer: (output) => {
      note.outcome = "read";
      return jsonResponse(output);
    },
    refuse: (error) =>
      error instanceof ManifestNotFoundError
        ? refusal(note, "manifest_not_found", 404)
        : error instanceof DocumentNotFoundError
          ? refusal(note, "document_not_found", 404)
          : error instanceof DecisionNotFoundError
            ? refusal(note, "decision_not_found", 404)
            : graphRefusal(note, error),
    unavailable: "inspector_unavailable",
    failed: ["inspection_failed", "causal_chain_inspection_failed"],
  });
}
