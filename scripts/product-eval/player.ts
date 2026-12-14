import { expect } from "vitest";
import { KEEPER, withScenario } from "../../apps/runtime/test/dev-world-scenario-fixture.js";
import { ApiRefusal, decodeOpaqueId } from "../../packages/client/src/index.js";
import { runTextClient } from "../../packages/client/text/text-client.js";

export function playerJourneys() {
  return withScenario("showcase", async (world, owner, ready) => {
    const { scope } = owner;
    const credential = async () => (ready.player as { credential: string }).credential;
    const signal = new AbortController().signal;
    const play = async (...commands: string[]) => {
      const lines: string[] = [];
      const rendered = Promise.withResolvers<void>();
      const client = await runTextClient({
        origin: world.origin,
        scope,
        credential,
        input: (async function* () {
          // Each play can use at most half the 60-second product journey deadline for its snapshot.
          const timer = setTimeout(
            () => rendered.reject(new Error("Missing initial scene")),
            30_000,
          );
          try {
            await rendered.promise;
          } finally {
            clearTimeout(timer);
          }
          yield* commands;
          yield "quit";
        })(),
        output: {
          write(line) {
            lines.push(line);
            if (line.startsWith(`Scene ${scope.spaceId}, revision `)) rendered.resolve();
          },
        },
      });
      try {
        await client.done;
      } finally {
        await client.stop();
      }
      return lines.join("");
    };
    const first = await play(
      "home",
      "ecology",
      `residents ${KEEPER}`,
      "influence fixture.snack-dish food",
    );
    // Leave until the next day's first routine decision (the showcase starts just before midnight).
    const status = await world.readWorldStatus(credential, scope, signal);
    const advanced = await fetch((ready.clock as { advance: string }).advance, {
      method: "POST",
      headers: {
        authorization: `Bearer ${await owner.credential()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ...scope,
        spanMs: Number(status.clock.dayLengthMs) - Number(status.clock.timeOfDayMs),
      }),
    });
    expect(advanced.status).toBe(200);
    expect(await advanced.json()).toMatchObject({ complete: true });
    const returned = await play("home", "journal");
    const { feed } = await world.readWorldStatus(credential, scope, signal);
    const { items } = await world.readAwaySummary(credential, scope, signal);
    const usage = await world.readUsage(owner);
    if ("refused" in usage) throw new Error(usage.refused);
    expect(usage.next).toBeNull();
    const modelCalls = usage.events.filter((event) => event.category === "model_call").length;
    const whyAvailability: { actionId: string; available: boolean }[] = [];
    const disclosures: { mode: string; label: string | null }[] = [];
    for (const action of feed) {
      let available = false;
      for (const eventId of action.sourceEventIds) {
        try {
          const why = await world.readWhy(credential, { ...scope, version: 1, eventId }, signal);
          // Recorded Why supplies a grounding mode but no disclosure label.
          disclosures.push({ mode: why.grounding.mode, label: null });
          available = true;
        } catch (error) {
          if (!(error instanceof ApiRefusal) || ![403, 404].includes(error.status)) throw error;
        }
      }
      whyAvailability.push({ actionId: action.id, available });
    }
    const listed = await world.listConversations(owner, decodeOpaqueId(KEEPER, "ObjectId"));
    if ("refused" in listed) throw new Error(listed.refused);
    expect(listed.sessions).toHaveLength(1);
    const outcome = await world.streamTalk(
      owner,
      {
        sessionId: listed.sessions[0]!.sessionId,
        messageId: "product-question",
        text: "What did you notice today?",
      },
      () => {},
      () => {},
    );
    if (outcome.kind !== "receipt") throw new Error(`showcase Talk ${outcome.kind}`);
    const { reply, session } = outcome.receipt;
    expect(reply.authorId).toBe(KEEPER);
    return {
      whyAvailability,
      disclosures: [...disclosures, { mode: reply.voiceMode, label: session.disclosure ?? null }],
      summaryCitations: {
        items: items.length,
        citedItems: items.filter((item) => item.sourceEventIds.length > 0).length,
        citations: items.reduce((n, item) => n + item.sourceEventIds.length, 0),
      },
      actionDiversity: {
        actions: feed.length,
        distinctActions: new Set(feed.map((item) => item.category)).size,
      },
      modelFreeLegibility: {
        modelCalls,
        sceneRendered: first.includes(`Scene ${scope.spaceId}`),
        statusRendered: first.includes("Home status:"),
        actionsRendered: returned.includes("Happening:") && !returned.includes("nothing visible"),
      },
      textJourneys: [
        { journey: "first-use", completed: first.includes("Home directory:") },
        { journey: "observe", completed: first.includes("Ecology:") },
        // The text client's say command speaks aloud. It cannot start Talk or read recorded Why.
        { journey: "converse", completed: false },
        { journey: "investigate", completed: first.includes("Residents:") },
        {
          journey: "influence",
          completed:
            /influence on fixture\.snack-dish (?:committed at revision|rejected: \S+)/u.test(first),
        },
        { journey: "return", completed: returned.includes("Journal summary:") },
        { journey: "why", completed: false },
      ],
    };
  });
}
