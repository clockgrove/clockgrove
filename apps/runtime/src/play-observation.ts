import type { CallToolResult } from "@modelcontextprotocol/server";

import { type Fields, message } from "./guest-tools/schema.js";

export interface PlayObservation {
  kind: "start" | "look" | "act" | "talk" | "picture" | "sound";
  outcome: "done" | "refused" | "held" | "failed";
  worldId: string;
  startMs: number;
  endMs: number;
  modelMs: number;
}

export function playKind(tool: string, args: Fields): PlayObservation["kind"] {
  if (tool === "play_start" || tool === "play_join") return "start";
  const action = message(args.action)?.kind;
  if (action === "talk") return "talk";
  if (
    tool === "play_hear" ||
    args.clip ||
    args.kind === "sound" ||
    action === "sound" ||
    args.turnMedia === "sound" ||
    args.turnMedia === "radio"
  )
    return "sound";
  if (
    args.kind === "photo" ||
    args.strip ||
    args.turnMedia === "painting" ||
    args.turnMedia === "pictures" ||
    args.turnMedia === "both" ||
    args.turnMedia === "strip"
  )
    return "picture";
  return [
    "play_act",
    "play_view_act",
    "play_sequence",
    "play_undo",
    "play_leave",
    "play_remove",
    "play_invite",
    "play_media_delete",
    "play_report",
  ].includes(tool)
    ? "act"
    : "look";
}

export function playOutcome(status: number, answer?: Fields): PlayObservation["outcome"] {
  if (Array.isArray(answer?.results)) {
    let result: PlayObservation["outcome"] = "done";
    for (const step of answer.results) {
      const value = message(message(step)?.outcome);
      if (!value || value.status === "skipped") continue;
      const state = classify(status, value);
      if (state === "failed") return state;
      if (state !== "done") result = state;
    }
    return result;
  }
  return classify(status, message(answer?.outcome) ?? answer);
}

function classify(status: number, outcome?: Fields): PlayObservation["outcome"] {
  const code = outcome?.code ?? outcome?.error;
  if (
    status === 429 ||
    code === "place_overloaded" ||
    code === "owner_mailbox_full" ||
    code === "owner_mailbox_expired" ||
    code === "world_catching_up" ||
    code === "runtime_action_rate_limited" ||
    code === "mcp_rate_limited" ||
    code === "action-running" ||
    code === "personal-details" ||
    code === "http-429" ||
    outcome?.status === "waiting"
  )
    return "held";
  if (
    status >= 500 ||
    outcome?.status === "failed" ||
    outcome?.status === "pending" ||
    code === "owner_unavailable" ||
    code === "personal-details-unavailable"
  )
    return "failed";
  if (status >= 400 || outcome?.status === "refused" || outcome?.status === "denied")
    return "refused";
  return "done";
}

/** MCP wraps both errors and ordinary world refusals in HTTP 200. */
export function toolOutcome(result: CallToolResult) {
  if (!result.isError) return playOutcome(200, message(result.structuredContent));
  const first = result.content[0];
  if (first?.type === "text") {
    try {
      const body = JSON.parse(first.text);
      return playOutcome(typeof body.status === "number" ? body.status : 400, body);
    } catch {
      // A transport error has no structured world refusal.
    }
  }
  return "failed";
}
