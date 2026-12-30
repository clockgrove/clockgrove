// test-tier: 1
// test-seconds: 5
// test-claim: A copy requires fresh consent to a collapse and preserves a pending fatal question without inheriting refusals.
// test-reason: Snapshot visibility, private history and branch commands must share the real journal.
import { fatalScene } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  readFatalQuestion,
} from "@clockgrove/persistence";
import { decodeResource, parseVisitorPolicy } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { playerHistory } from "../src/player-history.js";
import { recordCommittedRuleFirings } from "../src/rule-firings.js";
import { decodeStored, storedState } from "./stored-state.js";
import { testPlayerCaller } from "./trusted-context.js";
import { putResource, visitorFixture } from "./visitor-fixture.js";
import { visitorFork } from "./visitor-fork-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

it("requires fresh harm agreement, carries a waiting question and leaves refusals behind", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const world = await visitorFixture(
      fixture,
      "falling-light",
      undefined,
      false,
      async (source) => {
        const path = "policies/visitors.json";
        const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
        await putResource(source, "policies", path, {
          ...policy,
          livingOnly: true,
          game: { ...policy.game, harm: true },
          playerNeeds: { harmSteps: { collapse: 10000 } },
          actLengths: { care: 0, pickup: 0 },
        });
      },
    );
    const { sql, target, route, authorization, identity, submit } = world;
    const { timelineId: live } = target;
    const fork = await visitorFork(fixture, world);
    const open = async (id: string, cut: bigint) => {
      await withClient(fixture.environment, async (client) => {
        const artifacts = new PostgreSqlArtifactStore(client);
        for (let remaining = cut; remaining > 0n; remaining--) {
          const pass = await recordCommittedRuleFirings(
            client,
            artifacts,
            { scope: { ...target, ...route }, partitionSequence: cut },
            { submit: () => Promise.reject(new Error("unexpected rule command")) },
            false,
          );
          if (!pass.continue) break;
        }
      });
      const { branchTimelineId } = await fork(id);
      const timelineId = decodeOpaqueId(branchTimelineId, "TimelineId");
      const scope = { ...target, ...route, timelineId };
      await withClient(fixture.environment, (client) =>
        new PostgreSqlBranchTimelines(client, {
          artifacts: new PostgreSqlArtifactStore(client),
          decodeResource,
        }).materialize(
          constructTrustedExecutionContext({
            version: 1,
            ...scope,
            ...identity,
            ...testPlayerCaller,
            roles: ["member"],
            grants: ["runtime:world-command"],
            privacyCeiling: authorization.privacyCeiling,
            correlationId: id,
            requestId: id,
            codeVersion: "test",
            protocolVersion: 1,
          }),
          scope,
        ),
      );
      return timelineId;
    };
    const state = async (timelineId: typeof live) =>
      decodeStored(
        JSON.parse(
          await sql(
            `SELECT ${storedState()} FROM clockgrove.partition_states WHERE timeline_id='${timelineId}'`,
          ),
        ),
      ).state;
    const agree = (id: string, timelineId: typeof live) =>
      submit(
        id,
        { action: { kind: "harm-agreement", choice: "present" } },
        null,
        identity,
        "visitor.care",
        timelineId,
      );
    const lift = async (id: string, timelineId: typeof live, confirmCommandId?: string) =>
      submit(
        id,
        {
          action: { kind: "pickup", objectId: "beacon.chair" },
          ...(confirmCommandId && { confirmCommandId }),
        },
        (await state(timelineId)).revision,
        identity,
        "visitor.mobility",
        timelineId,
      );
    await submit("join");
    const agreed = await agree("agree", live);
    expect(agreed.value).toMatchObject({ status: "committed" });
    const copy = await open("safe", agreed.events[0]!.partitionSequence);
    expect((await lift("blocked", copy)).value).toMatchObject({ refusal: { code: "no-harm" } });
    expect((await state(copy)).visitors?.[0]?.needs?.health).toBe(10000);
    expect((await agree("fresh", copy)).value.status).toBe("committed");
    for (const [prefix, tl] of [
      ["source", live],
      ["copy", copy],
    ] as const) {
      expect((await lift(prefix, tl)).value).toMatchObject({
        refusal: { code: "confirmation-required" },
      });
      expect((await lift(`${prefix}-yes`, tl, prefix)).value.status).toBe("committed");
      expect((await state(tl)).visitors?.[0]?.needs?.health).toBe(0);
    }
    const sequence = BigInt(
      await sql(
        `SELECT covered_head_sequence FROM clockgrove.partition_states WHERE timeline_id='${live}'`,
      ),
    );
    const fatal = (id: string, tl: typeof live, confirmCommandId?: string) =>
      submit(
        id,
        {
          action: { kind: "fatal", agree: ["harm", "fatal"] },
          ...(confirmCommandId && { confirmCommandId }),
        },
        null,
        identity,
        "visitor.care",
        tl,
      );
    const warning = await fatal("pending", live);
    expect(warning.value).toMatchObject({ refusal: { code: "confirmation-required" } });
    const history = (tl: typeof live, request: Parameters<typeof playerHistory>[3]) =>
      withClient(fixture.environment, (client) =>
        playerHistory(client, authorization, { ...target, ...route, timelineId: tl }, request, {
          partitionId: route.partitionId,
          sequence,
        }),
      );
    const refused = await submit(
      "without-consent",
      { action: { kind: "fatal", agree: [] } },
      null,
      identity,
      "visitor.care",
    );
    expect(refused.value.status).toBe("refused");
    await history(live, {
      save: {
        id: "without-consent",
        kind: "fatal",
        operands: undefined,
        outcome: { status: "refused" },
      },
    });
    expect(await history(live, { refusalId: "without-consent" })).toMatchObject({
      refusal: { kind: "fatal" },
    });
    const waiting = await open("waiting", sequence);
    expect(await history(waiting, { recent: 10 })).toEqual({ acts: [] });
    expect(await history(waiting, { refusalId: "without-consent" })).toEqual({});
    const at: Parameters<typeof fatalScene> = [await state(waiting), identity, sequence];
    const question = await withClient(fixture.environment, (client) =>
      readFatalQuestion(client, authorization, fatalScene(...at), at),
    );
    expect(question?.question).toContain("Take the fatal step?");
    expect(question?.yes.confirm).not.toBe("pending");
    expect((await fatal("answer", waiting, question!.yes.confirm)).value.status).toBe("committed");
    expect((await state(live)).visitors?.[0]?.needs?.diedBy).toBeUndefined();
  });
});
