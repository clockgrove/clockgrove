import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  installAuthorization,
  joinsWorldCommandGroup,
  type PostgreSqlClient,
  type R2ObjectEraser,
  withClientTransaction,
} from "@clockgrove/persistence";

type Connect = <T>(run: (client: PostgreSqlClient) => Promise<T>) => Promise<T>;
type Decision = "upheld" | "overturned";
type Status = "open" | Decision;
interface Report {
  counts: Record<string, number>;
  chargedMicrousd: number;
  appeals: {
    id: string;
    sender: string;
    category: string;
    mode: string;
    at: string;
    status: Status;
  }[];
  withdrawals: { item: string; attempts: number; next_at: string }[];
  removals: { job: string; attempts: number; next_at: string }[];
}

type Answer =
  | {
      result: "refused";
      reason: string;
      appealable: boolean;
      record?(client: PostgreSqlClient): Promise<void>;
    }
  | {
      result: "file" | "words";
      /** Write checked content and attach the player's item in this transaction.
       * Throw on failure so cleanup retains the claim on any object written. */
      // A live policy or capacity change can still prevent attachment.
      record(client: PostgreSqlClient, key: string): Promise<void | "discard">;
    };

function key(job: string) {
  return `player-media/${job}`;
}

async function scalar<T>(client: PostgreSqlClient, sql: string, values: readonly unknown[]) {
  const { rows } = await client.query(sql, values);
  return (rows[0] as { value: T }).value;
}

/** Internal accounting port. The caller authenticates the sender or owner and
 * checks consent, capacity and grants before asking the world to act. */
export function playerMediaStore(
  connect: Connect,
  world: { tenantId: string; worldId: string },
  allowanceMicrousd: number,
) {
  const { tenantId, worldId } = world;
  const authorization = {
    tenantId: decodeOpaqueId(tenantId, "TenantId"),
    principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: ["operator_evidence"] },
  } as const;
  function transaction<T>(run: (client: PostgreSqlClient) => Promise<T>) {
    return connect(async (client) => {
      if (joinsWorldCommandGroup(client)) throw new Error("Media requires an independent commit");
      return withClientTransaction(client, { authorization }, () => run(client));
    });
  }
  const query = <T>(sql: string, ...values: unknown[]) =>
    transaction((client) => scalar<T>(client, sql, [tenantId, worldId, ...values]));
  return {
    begin(sender: string, kind: "photo" | "sound", mode: "open" | "invited", ceiling: number) {
      return query<string | null>(
        "SELECT clockgrove.begin_player_media($1,$2,$3,$4,$5,$6,$7) AS value",
        sender,
        kind,
        mode,
        allowanceMicrousd,
        ceiling,
      );
    },
    finish(job: string, sender: string, spentMicrousd: number | "unknown", answer: Answer) {
      return transaction(async (client) => {
        const scope = [tenantId, worldId, job, sender];
        const cost = Number.isSafeInteger(spentMicrousd) ? spentMicrousd : null;
        const refused = answer.result === "refused";
        if (
          !(await scalar<boolean>(
            client,
            "SELECT clockgrove.lock_player_media($1,$2,$3,$4) AS value",
            scope,
          ))
        )
          return false;
        let discarded = false;
        if (answer.record) {
          discarded = (await answer.record(client, key(job))) === "discard";
          await installAuthorization(client, authorization);
        }
        const settled = await scalar<boolean>(
          client,
          "SELECT clockgrove.finish_player_media($1,$2,$3,$4,$5,$6,$7,$8) AS value",
          [
            ...scope,
            cost,
            discarded ? "words" : answer.result,
            refused ? answer.reason : null,
            refused && answer.appealable,
          ],
        );
        if (!settled) throw new Error("Media check expired during settlement");
        // Settle the actual check cost even when the live rules no longer
        // permit an item. No object was written, so discard the words row too.
        if (discarded)
          await client.query("SELECT clockgrove.drop_player_media($1,$2,$3,$4)", scope);
        return true;
      });
    },
    attached(job: string) {
      return query<boolean>("SELECT clockgrove.player_media_attached($1,$2,$3) AS value", job);
    },
    queue(job: string) {
      return query<boolean>("SELECT clockgrove.queue_player_media($1,$2,$3) AS value", job);
    },
    drop(job: string, sender: string) {
      return query<boolean>(
        "SELECT clockgrove.drop_player_media($1,$2,$3,$4) AS value",
        job,
        sender,
      );
    },
    appeal(job: string, sender: string, submit: boolean) {
      return query<Status | null>(
        "SELECT clockgrove.player_media_appeal($1,$2,$3,$4,$5) AS value",
        job,
        sender,
        submit,
      );
    },
    decide(job: string, decision: Decision) {
      return query<boolean>(
        "SELECT clockgrove.decide_player_media($1,$2,$3,$4) AS value",
        job,
        decision,
      );
    },
    report() {
      return query<Report>("SELECT clockgrove.player_media_report($1,$2) AS value");
    },
  };
}

/** One cron page. A crash between delete and confirmation repeats an idempotent delete. */
export async function sweepPlayerMedia(connect: Connect, storage: R2ObjectEraser | undefined) {
  const query = (sql: string, values: readonly unknown[] = []) =>
    connect((client) => withClientTransaction(client, {}, () => client.query(sql, values)));
  const { rows } = await query("SELECT id FROM clockgrove.claim_player_media_removals()");
  for (const { id } of rows as { id: string }[]) {
    try {
      if (!storage) throw new Error("artifact bucket unavailable");
      await storage.delete(key(id));
    } catch {
      // The operator still needs a reference after the world's report disappears.
      console.error(JSON.stringify({ event: "player-media-removal-pending", job: id }));
      continue;
    }
    await query("SELECT clockgrove.confirm_player_media_removal($1)", [id]);
  }
}
