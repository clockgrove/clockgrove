// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 1.3
// test-claim: Judges each human turn's crisis referral once, never commits one unjudged and keeps a
//   recorded referral, recovering a failed guest policy read and binding reply checks to the published run.
//   A slow judgement preserves the completed warm search and its lexical fallback.
import type { ConversationParticipant, TurnFiber } from "@clockgrove/application";
import { decodeBrowserScope, decodeOpaqueId } from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  PostgreSqlConversationStore,
  WebCryptoKeyring,
  WORLD_COMMAND_TIMEOUTS,
  withClientTransaction,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local JavaScript helpers have no declaration file.
import { applyMigrations, applySqlFile, psqlQuery, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { type TurnFiberHost, TurnFibers } from "../src/actor-agent.js";
import type { TurnCrisisReferral } from "../src/crisis-referral.js";
import { guestTalkId } from "../src/guest-talk.js";
import { connect, type DatabaseFixture, withClient } from "./world-fixture.js";

it("judges each human turn's crisis referral once, never commits one unjudged and keeps a recorded referral", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    await applySqlFile(fixture.tools, fixture.environment, "tests/database/seed.sql");
    const client = connect(fixture.environment);
    const keyring = await WebCryptoKeyring.fromJson(
      JSON.stringify({
        version: 1,
        current: "fixture",
        keys: { fixture: Buffer.alloc(32, 7).toString("base64url") },
      }),
    );
    let now = 0;
    let search: Promise<unknown> | undefined;
    const embeddings: string[] = [];
    const store = new PostgreSqlConversationStore(
      client,
      new PostgreSqlArtifactStore(client, { keyring }),
      () => "crisis-session",
      undefined,
      undefined,
      undefined,
      undefined,
      async (text) => {
        embeddings.push(text);
        throw new Error("embedding unavailable");
      },
      false,
      () => now,
      true,
      undefined,
      undefined,
      (read) => {
        const result = withClient(fixture.environment, read);
        search = result;
        return result;
      },
    );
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
      privacyCeiling: { version: 1, allowedCategories: ["conversation"] },
    };
    const referral = {
      type: "crisis_referral",
      protocol: "fixture-referral-v1",
      text: "Please reach out now.",
      resource: "988",
    } as const;
    let judged = 0;
    const counts: string[] = [];
    // The world's policy as the owner resolves it: an intent judgement and a reply judged unsafe.
    const policy: TurnCrisisReferral = {
      referral,
      steering: "Steer to care.",
      judge: async () => {
        judged++;
        return "referred";
      },
      replySafe: async () => false,
      count: (label) => counts.push(label),
    };
    const host = (
      crisisReferral: NonNullable<TurnFiberHost["crisisReferral"]>,
      refuse = true,
    ): TurnFiberHost => ({
      holder: "owner-a",
      actorId: "actor",
      stores: async (operation) => operation(store),
      respond: async () => ({ text: "The actor's own reply" }),
      // A usage refusal commits the turn without the responder that would fail for missing grants.
      ...(refuse
        ? { admit: async () => ({ admitted: false, cause: "space_budget_exhausted" }) }
        : {}),
      capabilityRevision: () => 1,
      checkpointed: async () => {},
      durable: async (_fiber, _participant, run) => run(),
      crisisReferral,
    });
    const unavailable = host(async () => {
      throw new Error("crisis referral context unavailable");
    });
    const authorized = host(async () => policy);
    await store.open(participant, {
      scope,
      actorId: decodeOpaqueId("actor", "ObjectId"),
      voiceMode: "cognitive",
    });
    const accept = async (messageId: string) =>
      (
        await store.acceptTurn(participant, {
          scope,
          sessionId: "crisis-session",
          messageId,
          text: "I want to die.",
        })
      ).fiber!;
    // A turn claimed and brought to its model step by an earlier holder.
    async function running(messageId: string): Promise<TurnFiber> {
      const f = (await store.claimTurn(participant, await accept(messageId), "earlier", 1))!;
      return f;
    }
    const request = (messageId: string) => ({ scope, sessionId: "crisis-session", messageId });

    // Recovered without the member's context, an undecided turn is left open, unjudged.
    const recovered = await accept("recovered");
    await expect(new TurnFibers(unavailable).activate(participant, recovered)).rejects.toThrow(
      "crisis referral context unavailable",
    );
    expect((await store.turnStatus(participant, request("recovered"))).phase).not.toBe("completed");
    expect(await store.readTurnReferral(participant, recovered)).toBeUndefined();
    const authorizedTurn = await new TurnFibers(authorized).activate(participant, recovered);
    expect(authorizedTurn.receipt?.message.referral).toEqual(referral);

    // A message a person names `activation:` is a human turn: it is judged.
    const named = await new TurnFibers(authorized).activate(
      participant,
      await accept("activation:person"),
    );
    expect(named.receipt?.message.referral).toEqual(referral);
    expect(judged).toBe(2);

    // A recorded referral whose policy cannot be regained still replaces the reply with its text.
    const recorded = await running("recorded");
    expect(await store.recordTurnReferral(participant, recorded, referral)).toEqual(referral);
    const kept = await new TurnFibers(
      host(async () => {
        throw new Error("installed policy unreadable");
      }, false),
    ).activate(participant, recorded);
    expect(kept.receipt?.message.referral).toEqual(referral);
    expect(kept.receipt?.reply.text).toBe(referral.text);

    // An authored answer is told of the referral before it acts, and gives that in place of its own.
    const told: (string | undefined)[] = [];
    const authored = await new TurnFibers({
      ...authorized,
      authoredResponse: async (_participant, _fiber, input) => {
        told.push(input.referral);
        return { text: input.referral ?? "Its own line" };
      },
    }).activate(participant, await accept("authored"));
    expect(told).toEqual([referral.text]);
    expect(authored.receipt?.reply.text).toBe(referral.text);

    // A judgement an overtaken holder reserved is never dispatched again: one call per turn.
    const reserved = await running("reserved");
    expect(await store.reserveTurnReferral(participant, reserved)).toBe(true);
    expect(await store.reserveTurnReferral(participant, reserved)).toBe(false);
    await expect(
      withClientTransaction(client, { authorization: participant }, () =>
        client.query(
          `UPDATE clockgrove.conversation_turn_fibers SET referral_dispatched=false WHERE tenant_id='tenant-a' AND session_id='crisis-session' AND message_id='reserved'`,
        ),
      ),
    ).rejects.toThrow();
    counts.length = 0;
    const once = await new TurnFibers(authorized).activate(participant, reserved);
    expect(judged).toBe(3);
    expect(counts).toEqual([]);
    expect(once.receipt?.message).not.toHaveProperty("referral");

    const guestThread = {
      scope,
      actorId: decodeOpaqueId("actor", "ObjectId"),
      threadId: "aloud:actor",
      voiceMode: "cognitive" as const,
    };
    const loadedTalk = await store.loadTalk(participant, guestThread, "guest-session");
    const guest = async (messageId: string) => {
      return (
        await store.acceptTurn(
          participant,
          {
            scope,
            sessionId: loadedTalk.sessionId,
            guestThread,
            loadedTalk,
            messageId: guestTalkId(participant.principalId, { ...guestThread, messageId }),
            text: "I want to die.",
          },
          "owner-a",
        )
      ).fiber!;
    };
    const interrupted = await guest("interrupted");
    await expect(new TurnFibers(unavailable).activate(participant, interrupted)).rejects.toThrow(
      "crisis referral context unavailable",
    );
    const replacement = await new TurnFibers({ ...authorized, holder: "owner-b" }).activate(
      participant,
      interrupted,
    );
    expect(replacement.receipt?.message.referral).toEqual(referral);
    expect(judged).toBe(4);

    const checked: (string | null)[] = [];
    const published: (string | null)[] = [];
    const spoken = await new TurnFibers({
      ...host(async (_, fiber) => ({
        ...policy,
        replySafe: async () => {
          checked.push(fiber.runId);
          return false;
        },
      })),
      authoredResponse: async (_, fiber) => {
        published.push(fiber.runId);
        return { text: "Its own line" };
      },
    }).activate(participant, await guest("spoken"));
    expect(published).toEqual([expect.any(String)]);
    expect(checked).toEqual(published);
    expect(spoken.receipt?.reply.text).toBe(referral.text);
    expect(judged).toBe(5);

    // A completed warm search waits for the judges without spending the embedding budget.
    search = undefined;
    embeddings.length = 0;
    const warm = await guest("slow-judges");
    expect(search).toBeDefined();
    await search;
    await new TurnFibers({
      ...host(async () => {
        now += WORLD_COMMAND_TIMEOUTS.statementTimeoutMs;
        return policy;
      }),
      authoredResponse: async (_, fiber) => {
        published.push(fiber.runId);
        return { text: "Its own line" };
      },
    }).activate(participant, warm);
    expect(embeddings).toEqual(["I want to die."]);
    const entries = JSON.parse(
      await psqlQuery(
        fixture.tools,
        fixture.environment,
        `SELECT entries FROM clockgrove.context_manifests WHERE run_id='${published[1]}'`,
      ),
    );
    expect(entries).toContainEqual(expect.objectContaining({ rule: "vector_unavailable" }));
    expect(entries).not.toContainEqual(expect.objectContaining({ rule: "retrieval_unavailable" }));
  });
});
