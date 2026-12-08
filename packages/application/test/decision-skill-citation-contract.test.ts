import { readFileSync } from "node:fs";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { compileSkillPolicy, sha256Hex } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { type SkillValidationContext, skillRefusal } from "../src/cognition.js";
import { journalWakeTriage } from "../src/decision-shadow.js";
import type { Journal } from "../src/journal.js";
import { judgeWake } from "../src/wake-triage.js";

const path = "skills/snack-dish/SKILL.md";
const source = readFileSync(
  new URL(`../../kernel/test/fixtures/compiled-policy/${path}`, import.meta.url),
  "utf8",
);
const context: SkillValidationContext = {
  capabilities: ["perception.list"],
  entries: [
    {
      source: "document",
      sourceId: "fixture-goals",
      version: 1,
      label: "GOALS.md",
      scope: "actor",
      writeClass: "actor_writable",
      sessionId: null,
      state: "active",
      sourceHash: null,
      tokens: 1,
      decision: "included",
      rule: null,
      section: "governed",
      trust: "untrusted",
      promptOrder: 1,
    },
  ],
};

it("characterizes governed skill evidence and compilation for journalled wake choice IDs", async () => {
  const choices: string[] = [];
  const sink: Journal = {
    async execute(request) {
      expect(request.events).toHaveLength(1);
      const [draft] = request.events;
      expect(draft).toMatchObject({
        type: "WakeTriageRecorded",
        privacyClass: "operator_evidence",
        payload: { status: "picked", choice: "compiled_routine" },
      });
      choices.push(draft!.eventId);
      return { value: request.stableResult, events: [], projectionDelta: null };
    },
  };
  const scope = {
    tenantId: "tenant",
    worldId: "world",
    timelineId: "timeline",
    partitionId: "partition",
    spaceId: "space",
    streamId: "stream",
    authorization: {
      tenantId: decodeOpaqueId("tenant", "TenantId"),
      principalId: decodeOpaqueId("actor", "PrincipalId"),
      privacyCeiling: { version: 1 as const, allowedCategories: ["operator_evidence" as const] },
    },
  };
  for (let i = 0; i < 20; i++) {
    const record = await judgeWake({
      reserved: true,
      subject: {
        requestId: `session:message-${i}`,
        sessionId: "session",
        messageId: `message-${i}`,
        objectId: "actor",
        reason: "threshold",
        simulationTime: String(i),
        input: "hungry",
        prompt: "fixture",
        routines: [{ id: "food", kind: "threshold", input: "hungry", condition: "seek food" }],
      },
      policy: {
        policyVersion: "1",
        modelAlias: "wake-triage",
        model: "fixture",
        confidenceThreshold: 8000,
        dailyBudgetMicrousd: 1000,
        dailyBudgetZone: "UTC",
        maxCostMicrousd: 2,
      },
      decider: {
        pick: async () => ({
          status: "completed",
          label: "compiled_routine",
          confidence: 1,
          model: "fixture",
          costMicrousd: 1,
          latencyMs: 1,
        }),
      },
    });
    await journalWakeTriage(sink, scope, record);
  }
  expect(new Set(choices).size).toBe(20);
  const cite = (kind: string) => choices.map((id) => `- ${kind}:${id}@1`).join("\n");
  const govern = (content: string) => {
    const version = {
      documentId: "snack",
      path,
      content,
      state: "active" as const,
      version: 1,
      sourceHash: sha256Hex(new TextEncoder().encode(content)),
    };
    expect(compileSkillPolicy(version, context.capabilities).status).toBe("compiled");
    return skillRefusal(content, context);
  };
  expect(govern(source)).toBeUndefined();
  for (const kind of ["choice", "episode"]) {
    expect(govern(source.replace("- document:fixture-goals@1", cite(kind)))).toBe(
      "skill_citation_refused",
    );
  }
  const withChoices = `${source}\n## Journal choices\n${cite("choice")}\n`;
  expect(govern(withChoices)).toBeUndefined();
  expect(govern(withChoices.replace(choices[0]!, "unrecorded-choice"))).toBeUndefined();
});
