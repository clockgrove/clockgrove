import type { RunWalk } from "@clockgrove/contracts";
import { sha256Hex } from "@clockgrove/kernel";
import type { PostgreSqlClient } from "@clockgrove/persistence";
import { INSPECT_GRANT } from "./inspector.js";
import type { JournalPage } from "./journal-inspector.js";
import type { ModelCallPage } from "./model-calls.js";
import type { OwnerWorldPage } from "./owner-worlds.js";
import type { Route } from "./routes/group.js";
import { readBoundedText } from "./routes/requests.js";

/** Whose selectors and answers are read one by one below; any other keeps only its entry's ids. */
const detailed = new Set([
  "private-worlds/inspect",
  "private-worlds/list",
  "private-worlds/roster",
  "model-costs/query",
  "model-calls/search",
  "model-calls/rerun",
  "usage/query",
  "runs/inspect",
  "runs/search",
  "journal",
  "causal-chain",
  "previews/fork",
  "previews/point",
  "previews/fork-pair",
]);

/** An owner's reads that the observe grant opens to others too. The inspect grant's need no list. */
const observed = new Set(["why", "flashback", "view-trace", "residents/history"]);

const scopeKeys = new Set(["scope", "tenantId", "worldId", "timelineId", "spaceId"]);

function hashIds(input: unknown, page: Record<string, unknown>) {
  for (const [key, value] of Object.entries(fields(input))) {
    if (scopeKeys.has(key) || Array.isArray(value)) continue;
    if (typeof value === "string") {
      if (key.endsWith("Id") || key === "path") page[key + "Hash"] = digest(value);
    } else if (typeof value === "number") {
      if (key === "draftIndex" || key === "turn") page[key] = value;
    } else hashIds(value, page);
  }
}

interface Disclosure {
  callId: string;
  shown: boolean;
  reason?: string;
}

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function digest(value: unknown) {
  return sha256Hex(new TextEncoder().encode(JSON.stringify(value)));
}

/** Keep request selectors separate from bodies, prompts, caller metadata and log fields. */
export class InspectionOutcome {
  principalId?: string;
  private scope: Record<string, unknown> = {};
  private page: Record<string, unknown> = {};
  private listed: string[] = [];
  private calls: Disclosure[] = [];
  private conversation = false;
  private rerunCall?: string;
  copyId?: string;

  static forRoute({ path, right }: Pick<Route, "path" | "right">) {
    const operation = path.slice("/v1/runtime/".length);
    return detailed.has(operation) ||
      observed.has(operation) ||
      ("grant" in right && right.grant === INSPECT_GRANT)
      ? new InspectionOutcome(operation)
      : undefined;
  }

  private constructor(private readonly operation: string) {}

  target(body: unknown) {
    const { tenantId, worldId, timelineId, spaceId } = fields(body);
    this.scope = { tenantId, worldId, timelineId, spaceId };
  }

  /** Only after decoding. Arbitrary entry IDs and cursor strings never become stored text. */
  select(input: unknown) {
    const data = fields(input);
    if (this.operation === "model-calls/rerun" && typeof data.callId === "string") {
      this.rerunCall = data.callId;
    }
    if (!detailed.has(this.operation)) {
      hashIds(input, this.page);
      return;
    }
    const { limit, cursor } = fields(data.merged ?? data);
    const { fromMs, toMs, groupBy, feature, eventAfter, beforeSequence, replayTo } = data;
    const before = fields(data.clientReports).before;
    this.page = {
      limit,
      fromMs,
      from: data.from,
      to: data.to,
      toMs,
      groupBy,
      feature,
      eventAfter,
      status: data.status,
      beforeSequence: beforeSequence?.toString(),
      replayTo: replayTo?.toString(),
      allPlaces: data.merged ? true : undefined,
      reports: data.clientReports ? { before: before ?? null } : undefined,
      cursorHash: cursor ? digest(cursor) : undefined,
      lastPlayedAtMs: fields(cursor).lastPlayedAtMs,
      recordedAt: fields(cursor).recordedAt,
      event: data.event,
      journalPosition: fields(data.request).journalPosition?.toString(),
    };
    for (const key of [
      "entry",
      "callId",
      "commandId",
      "eventId",
      "scheduleId",
      "runId",
      "traceId",
      "sessionId",
      "actorId",
      "principalId",
      "after",
    ]) {
      if (data[key] !== undefined) this.page[key + "Hash"] = digest(data[key]);
    }
  }

  /** Project the actual response before serialization. A ceiling alone cannot prove disclosure. */
  served(result: unknown) {
    switch (this.operation) {
      case "private-worlds/inspect": {
        const page = result as OwnerWorldPage;
        this.listed = (page.worlds ?? page.events ?? []).map((item) => item.scope.worldId);
        break;
      }
      case "journal": {
        const { events, journalHead } = result as JournalPage;
        this.page.head = journalHead;
        this.page.first = events[0]?.journalPosition;
        this.page.last = events.at(-1)?.journalPosition;
        this.conversation = events.some((event) => event.privacyClass === "conversation");
        break;
      }
      case "causal-chain": {
        const view = fields(result);
        const command = fields(view.command ?? view);
        this.conversation =
          !!command.deliveries ||
          (Array.isArray(command.events) &&
            command.events.some((event) => fields(event).privacyClass === "conversation"));
        break;
      }
      case "model-calls/rerun": {
        // Only a resolved source can supply a trusted call ID. A refused
        // lookup keeps its fingerprint, never an arbitrary caller string.
        const { status } = fields(result);
        if (status === "ok" && this.rerunCall)
          this.calls.push({ callId: this.rerunCall, shown: true });
        else this.page.withheld = status;
        break;
      }
      case "model-calls/search": {
        const page = result as ModelCallPage;
        for (const call of page.calls) {
          if ("text" in call) {
            const reason = call.withheldReason;
            this.calls.push({ callId: call.callId, shown: !reason, ...(reason && { reason }) });
          }
        }
        if ("clientReports" in page)
          for (const report of page.clientReports?.reports ?? []) {
            if (report.words != null && !report.wordsWithheldReason) this.conversation = true;
            if ("modelCalls" in report)
              report.modelCalls.forEach((call, index) => {
                if (!call.input) return;
                const reason = fields(call.input).withheldReason;
                this.calls.push({
                  callId: report.reportId + ":" + index,
                  shown: !reason,
                  ...(typeof reason === "string" && { reason }),
                });
              });
          }
        break;
      }
      case "residents/history": {
        const { archives } = fields(result);
        this.conversation = Array.isArray(archives) && archives.length > 0;
        break;
      }
      case "runs/inspect":
        for (const run of (result as RunWalk).runs) {
          if (run.prompt?.text != null) this.conversation = true;
          for (const step of run.steps) {
            const shown = step.input?.text != null || step.output?.text != null;
            this.conversation ||= shown;
            for (const callId of step.modelCallIds ?? []) {
              this.calls.push({
                callId,
                shown,
                ...(!shown && {
                  reason: step.inputWithheldReason ?? step.outputWithheldReason ?? "unavailable",
                }),
              });
            }
          }
        }
    }
    this.conversation ||= this.calls.some((call) => call.shown);
  }

  async finish(
    request: Request,
    status: number,
    write: (inspection: InspectionOutcome, status: number) => Promise<void>,
  ) {
    if (
      status < 400 &&
      (this.operation === "private-worlds/list" || this.operation === "private-worlds/roster")
    )
      return;
    if (!request.bodyUsed && !this.scope.worldId) {
      // Authentication can fail before parsing. Use the preview route's 64 KiB
      // bound for best-effort target attribution, confirmed by the database.
      try {
        this.target(JSON.parse((await readBoundedText(request, 64 * 1024)) ?? ""));
      } catch {
        // Missing or malformed data leaves the target unknown.
      }
    }
    if (status >= 400) {
      this.calls = [];
      this.conversation = false;
      if (this.rerunCall) this.page.withheld = "refused";
    }
    await write(this, status);
  }

  async record(client: PostgreSqlClient, status: number) {
    const { tenantId, worldId, timelineId, spaceId } = this.scope;
    const ids = [tenantId, worldId, timelineId].map((id) =>
      typeof id === "string" && !id.includes("\0") ? id : null,
    );
    await client.query(
      "SELECT clockgrove.record_inspection_outcome($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
      [
        this.principalId ?? null,
        ...ids,
        typeof spaceId === "string" ? digest(spaceId) : null,
        this.operation,
        status,
        JSON.stringify(this.page),
        this.listed,
        this.copyId ?? null,
        this.conversation,
        JSON.stringify(this.calls),
      ],
    );
  }
}
