// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 1
// test-claim: Concurrent pilot model calls cannot exceed the turn or world budget.
import type { ConversationParticipant, TurnFiber } from "@clockgrove/application";
import { decodeBrowserScope, decodeOpaqueId } from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  PostgreSqlConversationStore,
  reservePilotModelCall,
  WebCryptoKeyring,
  withAtomicWorldCommands,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
import {
  applyMigrations,
  applySqlFile,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { type DatabaseFixture, truthOf, withClient } from "./world-fixture.js";

it("reserves pilot ceilings atomically across concurrent calls and sessions", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { tools, environment } = fixture;
    await applyMigrations(tools, environment);
    await applySqlFile(tools, environment, "tests/database/seed.sql");
    const sql = truthOf(fixture);
    const scope = decodeBrowserScope({
      tenantId: "tenant-a",
      worldId: "world-a",
      timelineId: "timeline-a",
      spaceId: "space-a",
    });
    const participant: ConversationParticipant = {
      tenantId: scope.tenantId,
      principalId: decodeOpaqueId("principal-a", "PrincipalId"),
      personaId: decodeOpaqueId("persona-a", "WorldPersonaId"),
      privacyCeiling: {
        version: 1,
        allowedCategories: ["conversation", "private_cognition", "operator_evidence"],
      },
    };
    await sql(`UPDATE clockgrove.world_memberships SET
      grants=ARRAY['runtime:world-operate','runtime:world-observe'],
      privacy_ceiling='${JSON.stringify(participant.privacyCeiling)}'
      WHERE tenant_id='tenant-a' AND principal_id='principal-a'`);
    const keyring = await WebCryptoKeyring.fromJson(
      JSON.stringify({
        version: 1,
        current: "fixture",
        keys: { fixture: Buffer.alloc(32, 7).toString("base64url") },
      }),
    );
    const turn = (sessionId: string) =>
      withClient(environment, async (client) => {
        const store = new PostgreSqlConversationStore(
          client,
          new PostgreSqlArtifactStore(client, { keyring }),
          () => sessionId,
        );
        await store.open(participant, {
          scope,
          actorId: decodeOpaqueId("actor", "ObjectId"),
          voiceMode: "cognitive",
        });
        const accepted = await store.acceptTurn(participant, {
          scope,
          sessionId,
          messageId: "message",
          text: "Hello",
        });
        const claimed = await store.claimTurn(participant, accepted.fiber!, "fixture", 1);
        const assembled = await store.assembleTurn(participant, claimed!);
        return (await store.advanceTurn(participant, assembled!, "model_running"))!;
      });
    const reserve = (fiber: TurnFiber, cost: number, who = participant) =>
      withClient(environment, (client) => reservePilotModelCall(client, who, fiber, cost));
    const first = await turn("first");
    await withClient(environment, async (client) => {
      await expect(
        withAtomicWorldCommands(client, participant, (scoped) =>
          reservePilotModelCall(scoped, participant, first, 50_000),
        ),
      ).rejects.toThrow("a pilot model reservation must commit on its own client");
    });
    expect(
      await reserve(first, 1, {
        ...participant,
        principalId: decodeOpaqueId("principal-a2", "PrincipalId"),
      }),
    ).toBe(false);
    expect(await reserve({ ...first, leaseEpoch: first.leaseEpoch + 1 }, 1)).toBe(false);
    expect(await reserve(first, 50_001)).toBe(false);
    expect(await reserve(first, 49_999)).toBe(true);
    expect((await Promise.all([reserve(first, 1), reserve(first, 1)])).sort()).toEqual([
      false,
      true,
    ]);
    const total =
      "SELECT reserved_microusd FROM clockgrove.pilot_world_budgets WHERE tenant_id='tenant-a'";
    expect(await sql(total)).toBe("50000");

    const second = await turn("second");
    const third = await turn("third");
    await sql(
      "UPDATE clockgrove.pilot_world_budgets SET reserved_microusd=4950000 WHERE tenant_id='tenant-a'",
    );
    expect((await Promise.all([reserve(second, 50_000), reserve(third, 50_000)])).sort()).toEqual([
      false,
      true,
    ]);
    expect(await sql(total)).toBe("5000000");
    expect(
      await sql("SELECT count(*) FROM clockgrove.pilot_turn_budgets WHERE tenant_id='tenant-a'"),
    ).toBe("2");
  });
});
