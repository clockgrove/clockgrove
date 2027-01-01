import { decodeOpaqueId, mediaProviderMessage, type PaintingScene } from "@clockgrove/contracts";
import {
  installAuthorization,
  joinsWorldCommandGroup,
  type PostgreSqlClient,
  withClientTransaction,
} from "@clockgrove/persistence";

type Connect = <T>(run: (client: PostgreSqlClient) => Promise<T>) => Promise<T>;
type Decision = "upheld" | "overturned";
type Status = "open" | Decision;
interface MediaTotals {
  shipped: number;
  shelf: number;
  joined: number;
  made: number;
  failed: number;
  madeMicrousd: number;
  failedMicrousd: number;
  savedMicrousd: number;
}
interface Report {
  paintings: MediaTotals & {
    missing: number;
    reasons: Record<"first" | "differs" | "look-changed" | "private", number>;
  };
  sounds: MediaTotals;
  scenes: { place: string; light: string; scene: PaintingScene; asks: number }[];
  counts: Record<string, number>;
  chargedMicrousd: number;
  appeals: {
    id: string;
    worldId: string;
    sender: string;
    category: string;
    mode: string;
    at: string;
    status: Status;
  }[];
  withdrawals: { item: string; worldId: string; attempts: number; next_at: string }[];
  removals: { job: string; worldId: string; attempts: number; next_at: string }[];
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

export function playerMediaKey(job: string) {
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
          discarded = (await answer.record(client, playerMediaKey(job))) === "discard";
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
    attached(jobs: readonly string[]) {
      return transaction(async (client) => {
        const { rows } = await client.query(
          `SELECT job FROM unnest($3::text[]) job
            WHERE CASE WHEN pg_input_is_valid(job, 'uuid')
                       THEN clockgrove.player_media_attached($1,$2,job::uuid) ELSE false END`,
          [tenantId, worldId, jobs],
        );
        return new Set((rows as { job: string }[]).map(({ job }) => job));
      });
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
    async report() {
      const { providerRefusal, ...report } = await query<Report & { providerRefusal: unknown }>(
        "SELECT clockgrove.player_media_report($1,$2) AS value",
      );
      const message = mediaProviderMessage(providerRefusal);
      return message ? { ...report, providerRefusal: message } : report;
    },
  };
}
