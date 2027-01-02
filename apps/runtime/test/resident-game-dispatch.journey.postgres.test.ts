// test-tier: 1
// test-seconds: 5
// test-claim: A character chooses after a free-text ruling and a timed-out turn, once each, and the owner reads how.
// test-reason: Real receipt claims, authority and replay span separate PostgreSQL transactions.
import {
  executeGameDeadline,
  inspectCommand,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  type WorldCommandPorts,
} from "@clockgrove/application";
import { type CommandId, decodeOpaqueId, decodePrivacyCeiling } from "@clockgrove/contracts";
import {
  PostgreSqlJournalRangeSource,
  PostgreSqlPersistenceTransactionPort,
  PostgreSqlWorldCommandJournal,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { putResource, visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

it("chooses once after a player's words and once after a deadline", () => play(false));
it("settles a deadline by fallback when the alarm loses the character answer", () => play(true));

async function play(loseAnswer: boolean) {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const calls: string[] = [];
    const characterModel: NonNullable<WorldCommandPorts["characterModel"]> = (actor, command) => ({
      async pick({ options }) {
        calls.push(actor + "/" + command);
        const choice = calls.length === 1 ? /axe/i : /agree/i;
        return {
          status: "completed",
          label: Object.keys(options).find((k) => choice.test(String(options[k]))) ?? "absent",
          model: "choose",
          confidence: null,
          costMicrousd: 0,
          latencyMs: 0,
        };
      },
    });
    let rulings = 0;
    const { submit, sql, authorization, target, route } = await visitorFixture(
      fixture,
      undefined,
      {
        alias: "judge",
        words: { alias: "judge", around: { people: [], residents: [], passed: [] } },
        async dispatch({ request }) {
          rulings++;
          const { tenantId, worldId, principalId, personaId, spaceId, callId, alias } = request;
          return {
            ok: true,
            reply: {
              status: "completed",
              record: {
                callId,
                alias,
                costMicrousd: 0,
                attribution: {
                  tenantId,
                  worldId,
                  principalId,
                  personaId,
                  actorId: null,
                  audience: { kind: "space", id: spaceId },
                },
              },
              value: {
                proposal: {
                  kind: "mark",
                  grade: 2,
                  toolId: "beacon.hammer",
                  targetId: "beacon.desk",
                },
              },
            },
          };
        },
      },
      true,
      async (source) => {
        for (const [key, fields] of Object.entries({
          clock: { time: "play" },
          visitors: {
            livingOnly: true,
            games: [
              {
                id: "table",
                name: "Table",
                about: "Play.",
                players: { min: 2, max: 2 },
                start: { on: "players" },
                turns: {
                  acts: ["take", "referee", "game-agree"],
                  pieces: ["beacon.desk", "beacon.hammer", "beacon.axe-01"],
                  leaveOnExit: false,
                  characters: [
                    {
                      actorId: "beacon.master",
                      fallback: "take",
                      moves: [
                        {
                          type: "visitor.mobility",
                          payload: { action: { kind: "pickup", objectId: "beacon.hammer" } },
                        },
                      ],
                      model: { alias: "choose", maxCostMicrousd: 1 },
                    },
                  ],
                  phases: [
                    {
                      id: "turn",
                      rule: "ordered",
                      end: { count: 1 },
                      deadlineMs: 4000,
                      onTimeout: "pass",
                    },
                  ],
                },
                endings: [
                  {
                    id: "late",
                    name: "Late",
                    how: "Wait.",
                    says: "Over.",
                    when: { is: "elapsed", ms: 900000 },
                    result: "neither",
                  },
                ],
              },
            ],
          },
        })) {
          const path = "policies/" + key + ".json";
          await putResource(source, "policies", path, {
            ...(decodeResource(source.resources[path]!, path) as object),
            ...fields,
          });
        }
      },
      characterModel,
      () => 1000n,
    );
    await submit("join");
    const start = await submit(
      "start",
      { action: { kind: "game-start", game: "table" } },
      null,
      undefined,
      "visitor.commons",
    );
    if (start.value.status !== "committed") throw new Error(JSON.stringify(start.value));
    const revision = BigInt(start.value.revision);
    const scratch = () =>
      submit(
        "scratch",
        { action: "Scratch a tally into the desk with the hammer." },
        revision,
        undefined,
        "visitor.referee",
      );
    const privacyCeiling = decodePrivacyCeiling({
      version: 1,
      allowedCategories: ["public_scene", "operator_evidence"],
    });
    const decided = (id: CommandId) =>
      withClient(fixture.environment, async (client) => {
        const { events } = await inspectCommand({ ...authorization, privacyCeiling }, id, {
          transactions: new PostgreSqlPersistenceTransactionPort(client),
          events: (reader) =>
            new JournalRangeReader(
              new PostgreSqlJournalRangeSource(client, reader),
              JOURNAL_EVENT_REGISTRY,
            ),
        });
        return events.filter((e) => e.type === "visitor.decision").map((e) => e.payload);
      });
    const { value, events, commandId } = await scratch();
    if (value.status !== "committed") throw new Error(JSON.stringify(value));
    expect((await scratch()).value).toEqual(value);
    expect(events.map((e) => e.type)).not.toContain("visitor.decision");
    const seat = { actorId: "beacon.master", game: "table", gameId: "game-1", phase: "turn" };
    const agree = "agree to stop the game of Table with visitor 1";
    const offered = ["pick up Hammer", agree, "pick up Axe"];
    expect(await decided(commandId)).toEqual([
      { ...seat, offered, choice: "pick up Axe", modelStatus: "picked" },
    ]);
    expect(rulings).toBe(1);
    expect(calls).toEqual(["beacon.master/scratch"]);
    expect(
      await sql(
        `SELECT payload#>>'{outcome,mark}' FROM clockgrove.events WHERE command_id='scratch' AND event_type='visitor.referee'`,
      ),
    ).toBe("2");
    expect(
      await sql(
        `SELECT count(*) FROM clockgrove.command_receipts WHERE command_id='scratch' AND referee_answer->>'ok'='true' AND character_answer ? 'gameCharacters'`,
      ),
    ).toBe("1");
    expect(
      await sql(`SELECT payload#>>'{action,objectId}' FROM clockgrove.events
       WHERE command_id='scratch' AND event_type='visitor.mobility' AND payload#>>'{action,kind}'='pickup'`),
    ).toBe("beacon.axe-01");
    const system = {
      ...authorization,
      principalId: decodeOpaqueId(`system:world:${target.worldId}`, "PrincipalId"),
    };
    const deadline = 5000n;
    class InterruptedJournal extends PostgreSqlWorldCommandJournal {
      override async recordRefereeAnswer(): Promise<void> {
        throw new Error("alarm interrupted before saving answer");
      }
    }
    const expire = (Journal = PostgreSqlWorldCommandJournal) =>
      withClient(fixture.environment, (client) =>
        executeGameDeadline(
          { authorization: system, target, route },
          BigInt(value.revision),
          deadline,
          {
            ...new PostgreSqlCommandOwner(client).behaviorPorts(system, {
              ...target,
              spaceId: route.spaceId,
            }),
            journal: new Journal(client),
            characterModel,
            wallTime: () => deadline,
          },
        ),
      );
    if (loseAnswer)
      await expect(expire(InterruptedJournal)).rejects.toThrow(
        "alarm interrupted before saving answer",
      );
    const timed = await expire();
    expect(timed.outcome).toBe("committed");
    expect((await expire()).value).toEqual(timed.value);
    expect(calls).toEqual(["beacon.master/scratch", "beacon.master/" + timed.commandId]);
    expect(await decided(timed.commandId)).toEqual([
      {
        ...seat,
        offered: ["pick up Hammer", agree],
        ...(loseAnswer
          ? { choice: "pick up Hammer", modelStatus: "unavailable" }
          : { choice: agree, modelStatus: "picked" }),
      },
    ]);
    if (loseAnswer) {
      expect(
        await sql(`SELECT payload#>>'{action,objectId}' FROM clockgrove.events
          WHERE command_id='${timed.commandId}' AND event_type='visitor.mobility' AND payload#>>'{action,kind}'='pickup'`),
      ).toBe("beacon.hammer");
      return;
    }
    expect(
      await sql(
        `SELECT count(*) FROM clockgrove.events WHERE command_id='${timed.commandId}' AND payload#>>'{fact,personaId}'='beacon.master' AND payload#>>'{fact,action}'='game-agree'`,
      ),
    ).toBe("1");
  });
}
