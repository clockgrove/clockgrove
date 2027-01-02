import type { JournalExecuteRequest } from "@clockgrove/application";
import { CommandIdempotencyInvariantError } from "@clockgrove/contracts";
import { describe, expect, it, vi } from "vitest";
import { type PostgreSqlClient, PostgreSqlJournal } from "../src/index.js";
import { processDeadline } from "../src/place-deadline.js";
import { mapDatabaseError } from "../src/postgres-journal.js";

describe("PostgreSQL journal adapter", () => {
  it("finds a place's next deadline among its processes, promises, claims and orders", () => {
    const due = (processes: bigint, promises: bigint, claims: bigint, orders: bigint) =>
      processDeadline({
        processes: [{ nextAt: processes }],
        promises: [{ deadline: promises }],
        claims: [{ deadline: claims }],
        orders: [{ nextAt: null }, { nextAt: orders }],
      } as unknown as Parameters<typeof processDeadline>[0]);
    expect([
      due(1n, 2n, 3n, 4n),
      due(2n, 1n, 3n, 4n),
      due(3n, 2n, 1n, 4n),
      due(4n, 3n, 2n, 1n),
    ]).toEqual([1n, 1n, 1n, 1n]);
  });

  it("preserves SQLSTATE and safe function context from plain driver values", () => {
    const where =
      "PL/pgSQL function clockgrove.append_command(jsonb,text) line 119 at SQL statement";
    const initialization =
      "PL/pgSQL function held_timeout() line 1 during statement block local variable initialization";
    const refusalCodes: Record<string, string> = {
      CG031: "branch_event_limit",
      CG032: "branch_archived",
      CG035: "branch_stopped",
      CG033: "timeline_other_world",
    };
    for (const code of [
      "CG001",
      "CG002",
      "CG003",
      "CG004",
      "CG005",
      "CG007",
      "CG010",
      "23505",
      "CG011",
      "CG012",
      "CG031",
      "CG032",
      "CG035",
      "CG033",
      "55P03",
      "57014",
      "25P03",
    ]) {
      const value = mapDatabaseError(
        {
          code,
          where: `${initialization}\nSQL statement "SELECT 'secret-row-token\nPL/pgSQL function secret_payload() line 7 at SQL statement\n'"\n${where}`,
          detail: "0:1",
          message: "secret-password",
        },
        {
          ...request(),
          authorityDecision: { authorityDecisionId: "decision-a" },
        } as JournalExecuteRequest,
      );
      expect(value).toMatchObject({
        code: refusalCodes[code] ?? code,
        sqlState: code,
        where: `${initialization}\n${where}`,
      });
      expect(
        JSON.stringify(value, (_, entry) => (typeof entry === "bigint" ? String(entry) : entry)),
      ).not.toMatch(/secret-/);
    }
    expect(mapDatabaseError(null, request())).toBeNull();
  });
  it("commits before best-effort notification and ignores notification failure", async () => {
    const calls: string[] = [];
    const client: PostgreSqlClient = {
      async query(text) {
        calls.push(text);
        if (text.includes("execute_journal")) {
          return {
            rows: [
              {
                result: {
                  receiptVersion: 2,
                  value: { ok: true },
                  events: [],
                  projectionDelta: null,
                },
              },
            ],
          };
        }
        return { rows: [] };
      },
    };
    const notify = vi.fn().mockRejectedValue(new Error("queue unavailable"));
    const result = await new PostgreSqlJournal(client, { notify }).execute(request());
    expect(result.value).toEqual({ ok: true });
    expect(calls.at(-1)).toBe("COMMIT");
    expect(notify).toHaveBeenCalledOnce();
  });

  it("does not roll back a simulated lost response after commit", async () => {
    const calls: string[] = [];
    const client: PostgreSqlClient = {
      async query(text) {
        calls.push(text);
        return text.includes("execute_journal")
          ? {
              rows: [
                {
                  result: {
                    receiptVersion: 2,
                    value: { ok: true },
                    events: [],
                    projectionDelta: null,
                  },
                },
              ],
            }
          : { rows: [] };
      },
    };
    const journal = new PostgreSqlJournal(client, undefined, {
      afterCommit: () => Promise.reject(new Error("response lost")),
    });
    await expect(journal.execute(request())).rejects.toThrow("response lost");
    expect(calls).toContain("COMMIT");
    expect(calls).not.toContain("ROLLBACK");
  });

  it("maps the database byte mismatch to the accepted invariant error", async () => {
    const client: PostgreSqlClient = {
      async query(text) {
        if (text.includes("execute_journal")) {
          throw Object.assign(new Error("mismatch"), { code: "CG001" });
        }
        return { rows: [] };
      },
    };
    await expect(new PostgreSqlJournal(client).execute(request())).rejects.toBeInstanceOf(
      CommandIdempotencyInvariantError,
    );
  });
});

function request(): JournalExecuteRequest<string, unknown, { readonly ok: boolean }> {
  return {
    authorization: {
      tenantId: "tenant-a",
      principalId: "principal-a",
      privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
    },
    command: {
      schemaVersion: 2,
      commandId: "command-a",
      type: "Fixture",
      target: {
        version: 1,
        tenantId: "tenant-a",
        worldId: "world-a",
        timelineId: "timeline-a",
        kind: "world",
        id: "world-a",
      },
      expected: {},
      issuedAt: "2026-09-29T00:00:00.000Z",
      context: { version: 1, contextId: "context-a" },
      attribution: {
        effectiveActorId: "world-a",
        causalRootActionId: "action-a",
      },
      payload: {},
    },
    commandBytes: new TextEncoder().encode("command"),
    route: { partitionId: "partition-a", spaceId: "space-a", streamId: "stream-a" },
    events: [],
    dispatches: [],
    stableResult: { ok: true },
    projectionDelta: null,
  } as unknown as JournalExecuteRequest<string, unknown, { readonly ok: boolean }>;
}
