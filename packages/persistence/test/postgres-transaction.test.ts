import { decodeOpaqueId } from "@clockgrove/contracts";
import { describe, expect, it } from "vitest";
import type { PostgreSqlClient } from "../src/index.js";
import { asWorldOwner, PostgreSqlPersistenceTransactionPort } from "../src/index.js";

describe("PostgreSQL transaction-local authorization", () => {
  it("installs all authority with local set_config calls", async () => {
    const calls: Array<readonly [string, readonly unknown[] | undefined]> = [];
    const client: PostgreSqlClient = {
      async query(text, values) {
        calls.push([text, values]);
        return { rows: [] };
      },
    };
    const adapter = new PostgreSqlPersistenceTransactionPort(client);
    await adapter.withAuthorization(
      {
        tenantId: decodeOpaqueId("tenant-a", "TenantId"),
        principalId: decodeOpaqueId("principal-a", "PrincipalId"),
        privacyCeiling: {
          version: 1,
          allowedCategories: ["public_scene", "conversation"],
        },
      },
      async () => "ok",
    );

    expect(calls.map(([sql]) => sql)).toEqual([
      "BEGIN",
      `SELECT set_config('app.tenant_id', $1, true), set_config('app.principal_id', $2, true),
            set_config('app.privacy_ceiling', $3, true), set_config('app.world_step', '', true),
            set_config('app.world_step_timeline', '', true),
            set_config('app.caller_kind', $4, true), set_config('app.authentication_method', $5, true)`,
      "COMMIT",
    ]);
    expect(calls[1]?.[1]).toEqual([
      "tenant-a",
      "principal-a",
      '{"version":1,"allowedCategories":["public_scene","conversation"]}',
      "",
      "",
    ]);
  });

  it("rolls back a failed operation", async () => {
    const calls: string[] = [];
    const client: PostgreSqlClient = {
      async query(text) {
        calls.push(text);
        return { rows: [] };
      },
    };
    const adapter = new PostgreSqlPersistenceTransactionPort(client);
    await expect(
      adapter.withAuthorization(
        {
          tenantId: decodeOpaqueId("tenant-a", "TenantId"),
          principalId: decodeOpaqueId("principal-a", "PrincipalId"),
          privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
        },
        () => Promise.reject(new Error("failed")),
      ),
    ).rejects.toThrow("failed");
    expect(calls.at(-1)).toBe("ROLLBACK");
  });

  it("ends the world owner step when the step throws", async () => {
    const calls: Array<readonly [string, readonly unknown[] | undefined]> = [];
    const client: PostgreSqlClient = {
      async query(text, values) {
        calls.push([text, values]);
        return { rows: [] };
      },
    };
    const own = { version: 1 as const, allowedCategories: ["public_scene" as const] };
    const authorization = {
      tenantId: decodeOpaqueId("tenant-a", "TenantId"),
      principalId: decodeOpaqueId("principal-a", "PrincipalId"),
      privacyCeiling: own,
    };
    await expect(
      asWorldOwner(client, authorization, { worldId: "world-a", timelineId: "timeline-a" }, () =>
        Promise.reject(new Error("failed")),
      ),
    ).rejects.toThrow("failed");
    expect(calls[0]?.[1]).toEqual([
      '{"version":1,"allowedCategories":["public_scene","private_cognition"]}',
      "world-a",
      "timeline-a",
    ]);
    expect(calls.at(-1)?.[0]).toContain("set_config('app.world_step', '', true)");
    expect(calls.at(-1)?.[1]).toEqual([JSON.stringify(own)]);
  });
});
