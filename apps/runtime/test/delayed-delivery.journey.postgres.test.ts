// test-tier: 1
// test-seconds: 6.4
// test-claim: Automatically resumes quiet-hour delivery after actor replacement without another
//   turn or duplicate send
// test-reason: A real-stack journey (native owner, PostgreSQL, HTTP surface): runs after each merge
//   to main.

import type { ConversationParticipant } from "@clockgrove/application";
import { decodeBrowserScope, decodeConversationSession } from "@clockgrove/contracts";
import { PostgreSqlGovernedDelivery } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { truthOf } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/delayed-delivery.journey.postgres.test.ts";
it("automatically resumes quiet-hour delivery after actor replacement without another turn or duplicate send", async () => {
  if (!isNativeWorldOwnerChild()) {
    await runNativeWorldOwnerProcess(FILE, "fixture/reference", {
      // The quiet-hour boundary and the alarm cadence follow the test's clock (issue 625).
      timeoutMs: 120_000,
      prepare: async (fixture) => {
        await truthOf(fixture)(`UPDATE clockgrove.world_memberships
          SET grants=array_append(grants,'runtime:world-observe'),
          privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation"]}'`);
      },
    });
    return;
  }
  await withNativeWorldOwner(async (owner) => {
    const actorId = "fixture.keeper";
    const post = async (path: string, fields: object) => {
      const result = await owner.request(path, { version: 1, ...fields });
      expect(result.status).toBe(200);
      return result.body;
    };
    const activation = (op: string, fields: object) =>
      post(`/v1/runtime/activations/${op}`, { scope: owner.scope, actorId, ...fields });
    const agent = (op: string) => post("/actor-agent", { scope: owner.scope, actorId, op });
    const session = decodeConversationSession(
      await post("/v1/runtime/conversations/create", {
        ...owner.scope,
        actorId,
        channel: "fake",
        threadId: "delayed-thread",
      }),
    );
    const participant: ConversationParticipant = {
      tenantId: session.scope.tenantId,
      ...session.participants[0]!,
      privacyCeiling: { version: 1, allowedCategories: ["conversation"] },
    };
    const target = {
      scope: decodeBrowserScope(owner.scope),
      actorId,
      sessionId: session.sessionId,
    };
    const governed = (client: Parameters<Parameters<typeof owner.withSqlClient>[0]>[0]) =>
      new PostgreSqlGovernedDelivery(client, () => new Date(owner.clock.now()));
    const configureConsent = (enabled: boolean, startMinute: number, endMinute: number) =>
      owner.withSqlClient((client) =>
        governed(client).configureConsent(participant, target, {
          enabled,
          timezone: "UTC",
          quietHours: { startMinute, endMinute },
          budgetLimit: 10,
        }),
      );
    const configuration = {
      id: "note",
      sessionId: session.sessionId,
      kind: "operator",
      nextWakeAt: null,
      intervalMs: null,
      input: "Send a quiet private note",
      priority: 1,
      enabled: true,
      compiledRoutine: "escalate",
      delivery: { urgency: "normal", quietHoursBehavior: "delay" },
    };
    const configure = () =>
      activation("configure", { configuration, policy: { allowModel: true, modelBudget: 10 } });
    const wake = (causalRoot: string) =>
      activation("wake", {
        wake: {
          configurationId: "note",
          causalRoot,
          reason: { kind: "operator", commandId: causalRoot },
          evidence: "fixture",
        },
      });
    // The owner's clock starts 5 s into a minute, so the quiet hours below begin with it.
    await owner.clock.set(Math.ceil(owner.clock.now() / 60_000) * 60_000 + 5_000);
    const now = new Date(owner.clock.now());
    const minute = now.getUTCHours() * 60 + now.getUTCMinutes();
    await configureConsent(true, minute, (minute + 2) % 1440);
    await configure();
    const first = await wake("quiet-note");
    expect(await owner.sql("SELECT status FROM clockgrove.deliveries")).toBe("delayed");
    expect(await owner.sql("SELECT count(*) FROM clockgrove.delivery_sink_receipts")).toBe("0");
    expect(await owner.sql("SELECT status FROM clockgrove.actor_activations WHERE leader")).toBe(
      "completed",
    );
    expect(((await agent("alarms")) as string[]).length).toBeGreaterThan(0);
    await owner.replace();
    // Past the recipient's UTC quiet-hour boundary on the test's clock, the SDK alarm the clock has
    // passed resumes it; no explicit resume call.
    await owner.clock.advance(120_000);
    await expect.poll(() => owner.sql("SELECT status FROM clockgrove.deliveries")).toBe("approved");
    expect(
      await owner.sql(
        "SELECT sink||':'||count(*) FROM clockgrove.delivery_sink_receipts GROUP BY sink",
      ),
    ).toBe("fake:1");
    expect(await wake("quiet-note")).toEqual(first);
    const replay = await owner.withSqlClient((client) =>
      governed(client).replay(
        participant,
        // The wake's reply, and so its delivery, is in the configured session's wake session.
        { ...target, sessionId: (first as { sessionId: string }).sessionId },
        `activation:${(first as { activationId: string }).activationId}`,
      ),
    );
    expect(replay?.status).toBe("approved");
    expect(await owner.sql("SELECT count(*) FROM clockgrove.delivery_sink_receipts")).toBe("1");
    expect(
      await owner.sql("SELECT count(*) FROM clockgrove.conversation_messages WHERE role='actor'"),
    ).toBe("1");
    const later = new Date(owner.clock.now());
    const laterMinute = later.getUTCHours() * 60 + later.getUTCMinutes();
    await configureConsent(true, (laterMinute + 1434) % 1440, (laterMinute + 6) % 1440);
    await wake("revoked-note");
    expect(
      await owner.sql("SELECT count(*) FROM clockgrove.deliveries WHERE status='delayed'"),
    ).toBe("1");
    await owner.sql(
      "UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-command')",
    );
    await configureConsent(true, 0, 0);
    const pending = await owner.withSqlClient(async (client) => {
      const delivery = governed(client);
      const address = {
        scope: decodeBrowserScope({ ...target.scope, spaceId: "unrelated-alarm-space" }),
        actorId,
        participant,
      };
      // Observe still permits scanning; dispatch must check the receipt's original space.
      const found = await delivery.pending(address);
      await delivery.resumePending(address, null);
      return found;
    });
    expect(pending).toBe(true);
    expect(
      await owner.sql("SELECT count(*) FROM clockgrove.deliveries WHERE status='delayed'"),
    ).toBe("1");
    expect(await owner.sql("SELECT count(*) FROM clockgrove.delivery_sink_receipts")).toBe("1");
    await configureConsent(false, 0, 0);
    await owner.sql(
      "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-command')",
    );
    // An explicit configuration change requests an early check, but never resumes a delivery itself.
    await configure();
    // Its check follows the one-minute delayed-contact cadence on the test's clock.
    await owner.clock.advance(60_000);
    await expect
      .poll(() =>
        owner.sql(
          "SELECT count(*) FROM clockgrove.deliveries WHERE receipt->>'reason'='consent_required'",
        ),
      )
      .toBe("1");
    expect(await owner.sql("SELECT count(*) FROM clockgrove.delivery_sink_receipts")).toBe("1");
    expect(await owner.sql("SELECT reserved_units FROM clockgrove.delivery_consent")).toBe("2");
  });
}, 150_000);
