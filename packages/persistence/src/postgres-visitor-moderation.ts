import {
  AuthorizationRefusedError,
  type RuntimeAuthorizationContext,
} from "@clockgrove/application";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

export type VisitorModerationAction = "dismiss" | "warn" | "mute" | "remove";

export interface VisitorModerationEntry {
  readonly id: string;
  readonly eventId: string | null;
  readonly speaker: string;
  readonly targets: readonly string[];
  readonly text: string;
  readonly flagged: boolean;
  readonly context: readonly string[];
  readonly action: VisitorModerationAction | null;
  readonly moderator: string | null;
}

export interface VisitorModerationNotice {
  readonly id: string;
  readonly eventId: string | null;
  readonly kind: "flagged" | "handled" | "lifted" | Exclude<VisitorModerationAction, "dismiss">;
  readonly reason?: string;
  readonly requestId?: string;
}

export interface VisitorReport extends VisitorModerationEntry {
  readonly reporter: string;
  readonly reportedAt: string;
  readonly note: string | null;
  readonly evidence: unknown;
  readonly reopens: string | null;
}

export class PostgreSqlVisitorModeration {
  constructor(private readonly client: PostgreSqlClient) {}

  async configure(
    authorization: RuntimeAuthorizationContext,
    worldId: string,
    terms: readonly string[] | null,
  ): Promise<void> {
    await this.call(
      authorization,
      worldId,
      "SELECT clockgrove.configure_visitor_moderation($1,$2,$3)",
      [terms],
    );
  }

  queue(
    authorization: RuntimeAuthorizationContext,
    worldId: string,
    afterId = "0",
  ): Promise<readonly VisitorModerationEntry[]> {
    return this.call<VisitorModerationEntry>(
      authorization,
      worldId,
      "SELECT clockgrove.visitor_moderation_queue($1,$2,$3) AS item",
      [afterId],
    );
  }

  /** File only evidence derived by the runtime from the caller's perceptions. */
  async report(
    authorization: RuntimeAuthorizationContext,
    worldId: string,
    personId: string,
    eventId: string | null,
    note: string | null,
    evidence: unknown,
    requestId: string,
    onCreated?: () => void,
  ): Promise<string> {
    const [id] = await this.call<string>(
      authorization,
      worldId,
      "SELECT clockgrove.report_visitor($1,$2,$3,$4,$5,$6,$7) AS item",
      [personId, eventId, note, evidence, requestId],
    );
    if (!id) throw new Error("Missing report receipt");
    if (id.startsWith("duplicate:")) return id.slice("duplicate:".length);
    onCreated?.();
    return id;
  }

  async dispute(
    authorization: RuntimeAuthorizationContext,
    worldId: string,
    kind: string,
    id: string,
  ): Promise<void> {
    await this.call(authorization, worldId, "SELECT clockgrove.dispute_refusal($1,$2,$3,$4)", [
      kind,
      id,
    ]);
  }

  /** The open player reports in the visitor queue, oldest first. */
  reports(authorization: RuntimeAuthorizationContext, worldId: string, afterId = "0") {
    return this.call<VisitorReport>(
      authorization,
      worldId,
      "SELECT clockgrove.visitor_reports($1,$2,$3,true) AS item",
      [afterId],
    );
  }

  async latestReport(authorization: RuntimeAuthorizationContext, worldId: string): Promise<string> {
    const [id] = await this.call<string>(
      authorization,
      worldId,
      "SELECT clockgrove.latest_visitor_report($1,$2) AS item",
      [],
    );
    return id ?? "0";
  }

  notices(
    authorization: RuntimeAuthorizationContext,
    worldId: string,
    afterId = "0",
  ): Promise<readonly VisitorModerationNotice[]> {
    return this.call<VisitorModerationNotice>(
      authorization,
      worldId,
      "SELECT clockgrove.visitor_moderation_notices($1,$2,$3) AS item",
      [afterId],
    );
  }

  async act(
    authorization: RuntimeAuthorizationContext,
    worldId: string,
    id: string,
    action: VisitorModerationAction,
    reason: string | null = null,
  ): Promise<void> {
    await this.call(
      authorization,
      worldId,
      "SELECT clockgrove.act_on_visitor_flag($1,$2,$3,$4,$5)",
      [id, action, reason],
    );
  }

  async undo(
    authorization: RuntimeAuthorizationContext,
    worldId: string,
    id: string,
  ): Promise<void> {
    await this.call(authorization, worldId, "SELECT clockgrove.undo_visitor_action($1,$2,$3)", [
      id,
    ]);
  }

  private async call<T>(
    authorization: RuntimeAuthorizationContext,
    worldId: string,
    query: string,
    args: readonly unknown[],
  ): Promise<readonly T[]> {
    if (
      authorization.callerKind !== "person" ||
      authorization.authentication?.method !== "issuer-token"
    )
      throw new AuthorizationRefusedError("Visitor moderation requires a person.");
    return withClientTransaction(this.client, { authorization }, async () => {
      const { rows } = await this.client.query(query, [authorization.tenantId, worldId, ...args]);
      return rows.map((row) => (row as { item: T }).item);
    });
  }
}
