// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: Packs refuse impossible work and a standing read teaches its player at the declared time on a running clock.
import { advanceDueWork, decodeCanonicalNode } from "@clockgrove/application";
import { PostgreSqlDueWorkReader, PostgreSqlWorldCommandJournal } from "@clockgrove/persistence";
import { createSimulatorPackPorts } from "@clockgrove/simulator";
import { decodeResource, validateWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { editVisitorPolicy } from "../../../packages/simulator/test/fixtures/winnability.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { putResource, visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

it("refuses impossible work and runs a timed reading lesson", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { submit, sql, identity, provisioned, visitors } = await visitorFixture(
      fixture,
      undefined,
      undefined,
      false,
      async (source) => {
        const path = "policies/visitors.json";
        await putResource(source, "policies", path, {
          ...(decodeResource(source.resources[path]!, path) as object),
          workActs: ["keep", "tear", "join", "say", "read", "unknown", "amount-clash", "write"],
          actLengths: { join: 1000, read: 0 },
        });
        const pack = await validateWorldPack(
          source,
          createSimulatorPackPorts({ sha256: sha256Hex }),
        );
        if (pack.ok) throw new Error("accepted impossible standing work");
        expect(pack.error.code).toBe("INVALID_POLICY");
        expect(pack.error.message.match(/workActs\[\d+\]/g)).toEqual([
          "workActs[0]",
          "workActs[1]",
          "workActs[2]",
          "workActs[3]",
          "workActs[4]",
          "workActs[5]",
          "workActs[6]",
          "workActs[7]",
        ]);
        await editVisitorPolicy(source, (policy) => ({
          ...policy,
          workActs: ["read", "keep"],
          actLengths: { read: 2000, keep: 1000 },
          knowHow: [
            {
              id: "aid",
              name: "First aid",
              opens: [{ use: "pry", targetId: "beacon.chest" }],
              readIn: ["beacon.desk"],
            },
          ],
        }));
      },
    );
    await submit("join");
    const action = { kind: "read", objectId: "beacon.desk" };
    const result = await submit(
      "lesson",
      {
        instruction: { kind: "work", type: "visitor.commons", payload: { action }, count: 1 },
      },
      null,
      identity,
      "visitor.stand",
    );
    expect(result.outcome).toBe("committed");
    const due = provisioned.world.birth.state.simulationTime + 2000n;
    await withClient(fixture.environment, (client) =>
      advanceDueWork(
        { ...provisioned.partition, through: due, settle: true },
        {
          dueWork: new PostgreSqlDueWorkReader(client),
          journal: new PostgreSqlWorldCommandJournal(client),
          behavior: { ...provisioned.behavior, visitorPolicyFor: async () => visitors.policy },
        },
      ),
    );
    const learned = JSON.parse(
      await sql(
        "SELECT json_agg(json_build_array(simulation_time::text,payload->'kernelEvent')) FROM clockgrove.events WHERE event_type='person.learned' AND causation_id='lesson:event:0'",
      ),
    );
    expect(learned).toHaveLength(1);
    expect(learned[0][0]).toBe(due.toString());
    expect(decodeCanonicalNode(learned[0][1])).toMatchObject({
      payload: {
        person: { kind: "persona", personaId: identity.personaId },
        knowHow: "aid",
        by: action,
        source: "read",
      },
    });
  });
});
