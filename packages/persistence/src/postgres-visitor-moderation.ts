import {
  AuthorizationRefusedError,
  type RuntimeAuthorizationContext,
} from "@clockgrove/application";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

export type VisitorModerationAction = "warn" | "mute" | "remove";

export interface VisitorModerationEntry {
  readonly id: string;
  readonly eventId: string;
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
  readonly eventId: string;
  readonly kind: "flagged" | VisitorModerationAction;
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
  ): Promise<void> {
    await this.call(authorization, worldId, "SELECT clockgrove.act_on_visitor_flag($1,$2,$3,$4)", [
      id,
      action,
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
