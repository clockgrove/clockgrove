// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 2
// test-claim: The installed pebble policy excludes daylight discovery, journals a forbidden ruling
//   and allows touch in darkness.
import {
  createModelGateway,
  InMemoryModelBudget,
  planVisitorRefereeCall,
  ScriptedModelProvider,
} from "@clockgrove/model-gateway";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { visitorFixture } from "./visitor-fixture.js";
import type { DatabaseFixture } from "./world-fixture.js";

it("journals a forbidden referee discovery and lets touch find the humming pebble in darkness", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const alias = {
      alias: "referee",
      policyVersion: "fixture",
      routes: [
        {
          id: "primary",
          provider: "scripted",
          model: "fixture@1",
          credential: null,
          priceUsdPerMTok: { input: 0, output: 5 },
        },
      ],
      maxInputTokens: 4096,
      maxOutputTokens: 64,
      timeouts: { firstByteMs: 1000, idleMs: 1000, totalMs: 3000 },
    } as const;
    const scripted = new ScriptedModelProvider({
      primary: [
        {
          kind: "reply",
          chunks: ['{"proposal":{"kind":"found","thing":"hidden-10"}}'],
          inputTokens: 30,
          outputTokens: 8,
        },
      ],
    });
    const gateway = createModelGateway({
      aliases: [alias],
      adapters: { scripted },
      budget: new InMemoryModelBudget(() => 1000),
      accounting: { record: () => undefined },
    });
    const { submit, identity, sql } = await visitorFixture(fixture, "pebble-day", {
      alias: alias.alias,
      async dispatch({ request }) {
        const call = planVisitorRefereeCall(gateway, alias, request);
        if (!call) throw new Error("Expected a planned referee call");
        return { ok: true, reply: await call.send() };
      },
    });
    await submit("join");
    const action = "I feel around for the humming pebble";
    const refusal = { code: "state-condition", reason: "The pebble must hum in the dark." };
    await submit(
      "feel",
      { toolId: "beacon.hammer", targetId: "beacon.desk", action },
      0n,
      identity,
      "visitor.referee",
    );
    expect(scripted.calls.map((call) => JSON.parse(call.messages[0]!.text))).toMatchObject([
      {
        action,
        conditions: [
          {
            thing: "hidden-10",
            state: "found",
            actions: ["touch", "referee"],
            dark: true,
            soundId: "hum",
            reason: "The pebble must hum in the dark.",
          },
        ],
        offers: [
          { kind: "mark", grade: 1 },
          { kind: "mark", grade: 2 },
          { kind: "mark", grade: 3 },
        ],
      },
    ]);
    expect(
      JSON.parse(
        await sql(
          "SELECT payload FROM clockgrove.events WHERE command_id='feel' AND event_type='visitor.referee'",
        ),
      ),
    ).toMatchObject({
      outcome: { changed: false, ...refusal },
      effect: { transition: null, revision: "0" },
    });
    expect(
      await submit("lit-touch", { action: { kind: "touch" } }, null, identity, "visitor.sense"),
    ).toMatchObject({
      events: [],
      value: { refusal },
    });
    expect(
      await sql(
        "SELECT count(*) FROM clockgrove.events WHERE event_type='visitor.sense' AND payload->>'kind'='discovered' AND NOT payload ? 'felt'",
      ),
    ).toBe("0");
  });
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { submit, identity, sql } = await visitorFixture(fixture, "pebble-dark");
    await submit("join");
    expect(
      (await submit("dark-touch", { action: { kind: "touch" } }, null, identity, "visitor.sense"))
        .value,
    ).toMatchObject({
      found: [
        { id: "visitor-object-9", name: "Humming pebble" },
        ...["larder", "cistern", "hammer", "desk", "chair", "chest", "glass"].map((id) => ({
          id: `beacon.${id}`,
        })),
      ],
    });
    expect(
      await sql(
        "SELECT command_id FROM clockgrove.events WHERE event_type='visitor.sense' AND payload->>'kind'='discovered' AND NOT payload ? 'felt'",
      ),
    ).toBe("dark-touch");
  });
});
