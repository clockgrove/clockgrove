// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: Native preview sink failure rolls back and retries the genuine response without real
//   delivery or duplicates.
import { decodeBrowserScope, decodeConversationSession } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { FakeConversationAdapter } from "../src/channel-adapters.js";
import { forkAsFixtureMember } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";
import { grantFixtureConversation } from "./world-owner/preview-conversation.js";

const file = "apps/runtime/test/preview-sink-recovery.journey.postgres.test.ts";
it("rolls back an interrupted native preview sink and retries its genuine response exactly once", async () => {
  if (!isNativeWorldOwnerChild()) return runNativeWorldOwnerProcess(file, "fixture/reference");
  await withNativeWorldOwner(async (owner) => {
    await owner.sql(`UPDATE clockgrove.world_memberships SET grants=grants || ARRAY['runtime:world-observe','runtime:world-author'],
      privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}'
      WHERE principal_id='principal-runtime'`);
    const { branchTimelineId } = await forkAsFixtureMember(owner, "sink-failure", {
      modelCallLimit: 2,
    });
    await grantFixtureConversation(owner, branchTimelineId);
    const scope = decodeBrowserScope({ ...owner.scope, timelineId: branchTimelineId });
    const channel = new FakeConversationAdapter(async (path, body) => {
      const response = await owner.request(path, body);
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return response.body;
    }, scope);
    const session = decodeConversationSession(
      await channel.create("fixture.keeper", "sink-recovery"),
    );
    await owner.sql(`CREATE SEQUENCE clockgrove.preview_sink_faults;
      GRANT USAGE,SELECT ON SEQUENCE clockgrove.preview_sink_faults TO clockgrove_runtime;
      CREATE FUNCTION clockgrove.interrupt_preview_sink() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.sink='preview' AND NEW.timeline_id='${scope.timelineId}' THEN
        PERFORM nextval('clockgrove.preview_sink_faults');
        RAISE EXCEPTION 'interrupted preview sink' USING ERRCODE='P5391';
      END IF; RETURN NEW; END $$;
      CREATE TRIGGER interrupt_preview_sink BEFORE INSERT ON clockgrove.delivery_sink_receipts
        FOR EACH ROW EXECUTE FUNCTION clockgrove.interrupt_preview_sink()`);
    expect(
      await owner.request("/v1/runtime/talk", {
        version: 1,
        ...scope,
        sessionId: session.sessionId,
        messageId: "callback-garden-message",
        text: "Check the garden at noon.",
      }),
    ).toEqual({ status: 503, body: { error: "turn_interrupted" } });
    // nextval survives rollback, proving the genuine response reached the injected sink fault.
    expect(
      await owner.sql(
        "SELECT last_value::text || '/' || is_called::text FROM clockgrove.preview_sink_faults",
      ),
    ).toBe("1/true");
    expect(
      await owner.sql(
        `SELECT count(*) FROM clockgrove.deliveries WHERE timeline_id='${scope.timelineId}'`,
      ),
    ).toBe("0");
    expect(
      await owner.sql(
        `SELECT count(*) FROM clockgrove.delivery_sink_receipts WHERE timeline_id='${scope.timelineId}'`,
      ),
    ).toBe("0");
    await owner.sql(
      "DROP TRIGGER interrupt_preview_sink ON clockgrove.delivery_sink_receipts; DROP FUNCTION clockgrove.interrupt_preview_sink()",
    );

    const talk = () =>
      owner.request("/v1/runtime/talk", {
        version: 1,
        ...scope,
        sessionId: session.sessionId,
        messageId: "callback-garden-message",
        text: "Check the garden at noon.",
      });
    const recovered = await talk();
    expect(recovered.status, JSON.stringify(recovered.body)).toBe(200);
    expect(await talk()).toEqual(recovered);
    const inbox = await owner.request("/v1/runtime/deliveries/preview-inbox", {
      version: 1,
      ...scope,
      actorId: "fixture.keeper",
      sessionId: session.sessionId,
      after: null,
    });
    expect(inbox).toMatchObject({
      status: 200,
      body: { receipts: [{ sink: "preview", status: "approved" }], nextAfter: null },
    });
    expect(
      await owner.sql(
        `SELECT count(*) FROM clockgrove.delivery_sink_receipts WHERE timeline_id='${scope.timelineId}' AND sink='preview'`,
      ),
    ).toBe("1");
    expect(
      await owner.sql(
        `SELECT count(*) FROM clockgrove.delivery_sink_receipts WHERE timeline_id='${owner.scope.timelineId}'`,
      ),
    ).toBe("0");
  });
}, 30_000);
