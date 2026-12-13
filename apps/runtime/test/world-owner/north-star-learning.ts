import type { ForkResult } from "@clockgrove/application";
import { type DocumentVersionView, decodeConversationSession } from "@clockgrove/contracts";
import { expect } from "vitest";
import { captureNorthStarRain } from "../../../../tests/e2e/north-star/captured-rain.js";
import {
  cognitionNorthStarFaults,
  withNorthStarObservers,
} from "../../../../tests/e2e/north-star/cognition-faults.js";
import { northStarOwnerRecovery } from "../../../../tests/e2e/north-star/owner-recovery.js";
import { northStarPolicy } from "../../../../tests/e2e/north-star/policy.js";
import { capturedNorthStarResearch } from "../../../../tests/e2e/north-star/research.js";
import { advanceCommand } from "../world-fixture.js";
import { elderSourceLesson } from "./elder-source-lesson.js";
import { partitionTime, writeFoodGuide } from "./field-guide-writer.js";
import type { NativeWorldOwner } from "./native-harness.js";
import { NativeDriver } from "./native-parity.js";
import { recordVisibleShelterLesson } from "./visible-shelter-lesson.js";

export async function northStarLearning(owner: NativeWorldOwner, taught: boolean) {
  if (taught)
    return withNorthStarObservers(owner, (observed, connected) =>
      northStarLearningRun(observed, taught, connected),
    );
  return northStarLearningRun(owner, taught);
}

async function northStarLearningRun(
  owner: NativeWorldOwner,
  taught: boolean,
  connected: (on: boolean) => Promise<void> = async () => {},
) {
  let cut: ForkResult | undefined;
  let witness: Awaited<ReturnType<typeof northStarOwnerRecovery>> | undefined;
  let remainingFaults: Awaited<ReturnType<typeof cognitionNorthStarFaults>> | undefined;
  let capture: Awaited<ReturnType<typeof captureNorthStarRain>> | undefined;
  let authoredSessionId: string | undefined;
  console.error("NORTH_STAR_TIMING", Date.now(), "elder start", { taught });
  const run = await elderSourceLesson(owner, taught, true, {
    settleMovementOnAdvance: true,
    shareGuide: true,
    storm: async () => {
      capture = await captureNorthStarRain(owner, 112n * 86400000n + 86150000n, taught);
      return capture;
    },
    ...(taught
      ? {
          beforeChoice: async (source) => {
            const actorId = "fixture.keeper";
            const post = (path: string, fields: object) =>
              owner.request(path, { version: 1, ...owner.scope, ...fields });
            const created = await post("/v1/runtime/conversations/create", { actorId });
            expect(created.status).toBe(200);
            const sessionId = decodeConversationSession(created.body).sessionId;
            authoredSessionId = sessionId;
            const path = "skills/rain-shelter/SKILL.md";
            const sections = {
              Trigger: "Rain is falling.",
              Preconditions: "A shelter is perceived.",
              Steps: "1. Inspect the porch before choosing cover.",
              Capabilities: "- perception.list",
              Evidence: `- belief:${source.beliefId}@${source.revision}`,
              Confidence: "0.6",
              "Owner and scope": "Keeper, this world timeline.",
              "Safety class": "actor-write",
            };
            const editions: DocumentVersionView[] = [];
            for (const [index, steps] of [
              sections.Steps,
              "1. Compare the porch with other perceived shelters before choosing cover.",
            ].entries()) {
              const content = Object.entries({ ...sections, Steps: steps })
                .map(([heading, body]) => `## ${heading}\n${body}\n`)
                .join("");
              const talk = await post("/v1/runtime/talk", {
                sessionId,
                messageId: `north-star-skill-${index}`,
                text: `fixture:propose ${path}\n${content}`,
              });
              expect(talk.status, JSON.stringify(talk.body)).toBe(200);
              const read = await owner.request(
                "/v1/runtime/actor-documents/read",
                { version: 1, ...owner.scope, actorId, path },
                "outsider-session-token",
              );
              expect(read.status, JSON.stringify(read.body)).toBe(200);
              const document = read.body as DocumentVersionView;
              expect(document).toMatchObject({
                version: index + 1,
                kind: "skill",
                proposer: "model",
                content,
              });
              expect(document.runId).toMatch(/^run-/u);
              editions.push(document);
            }
            expect(editions[1]!.documentId).toBe(editions[0]!.documentId);
            return { editions };
          },
        }
      : {}),
  });
  console.error("NORTH_STAR_TIMING", Date.now(), "elder end", { taught });
  expect(capture).toBeDefined();
  const weather = JSON.parse(
    await owner.sql(
      `SELECT coalesce(json_agg(event_id ORDER BY journal_position),'[]')::text
       FROM clockgrove.events WHERE event_type IN ('weather.changed','weather.transitioned')
         AND journal_position <= (SELECT journal_position FROM clockgrove.events
           WHERE event_id='${run.shelter.elderDirect.sourceEventId}')`,
    ),
  );
  expect(weather).toEqual([capture!.weatherEventId]);
  const teacherTime = BigInt(
    await owner.sql(
      `SELECT simulation_time FROM clockgrove.events WHERE event_id='${run.shelter.elderDirect.sourceEventId}'`,
    ),
  );
  expect(teacherTime / 86400000n).toBeLessThan(BigInt(run.choice.simulationTime) / 86400000n);
  await recordVisibleShelterLesson(run, taught);
  if (!taught) return { ...run, captured: capture!, consolidation: null };
  console.error("NORTH_STAR_TIMING", Date.now(), "research start");
  const research = await capturedNorthStarResearch(
    owner,
    {
      capturedWeatherEventId: capture!.weatherEventId,
      learnerBeliefId: run.shelter.kitTestimony!.beliefId,
      learnerBeliefEventId: run.shelter.kitTestimony!.beliefEventId,
      decisionCommandId: run.choice.commandId,
      decisionDraftIndex: run.choice.draftIndex,
    },
    async () => {
      await connected(false);
      try {
        console.error("NORTH_STAR_TIMING", Date.now(), "owner recovery start");
        witness = await northStarOwnerRecovery(
          owner,
          authoredSessionId!,
          run.choice.commandId,
          capture!.workflowRetry!,
        );
        console.error("NORTH_STAR_TIMING", Date.now(), "owner recovery end");
      } finally {
        await connected(true);
      }
    },
    async () => {
      console.error("NORTH_STAR_TIMING", Date.now(), "initial faults start");
      remainingFaults = await cognitionNorthStarFaults(owner, witness!);
      console.error("NORTH_STAR_TIMING", Date.now(), "initial faults end");
    },
  );
  console.error("NORTH_STAR_TIMING", Date.now(), "research end; policy start");
  const policy = await northStarPolicy(
    owner,
    {
      beliefId: run.shelter.kitRevisit.beliefId,
      commandId: run.choice.commandId,
      draftIndex: run.choice.draftIndex,
    },
    (prepared) => {
      cut = prepared;
    },
  );
  console.error("NORTH_STAR_TIMING", Date.now(), "policy end");
  const advance = async (key: string) => {
    console.error("NORTH_STAR_TIMING", Date.now(), "advance start", key);
    const time = BigInt(await partitionTime(owner));
    const aged = await owner.submit(
      advanceCommand(owner.world, `north-star-${key}`, time + 600001n, null, {
        maxInputs: 1024,
        maxEvents: 4096,
      }),
    );
    expect(aged.status, JSON.stringify(aged.body)).toBe(200);
    await new NativeDriver(owner, Promise.resolve(), true).settle();
    console.error("NORTH_STAR_TIMING", Date.now(), "advance end", key);
  };
  await advance("age-episodes");
  const consolidation = JSON.parse(
    await owner.sql(`SELECT json_build_object('eventId',event_id,'payload',payload)::text
    FROM clockgrove.cognitive_events WHERE actor_id='fixture.keeper' AND event_type='EpisodeAccessibilityChanged'
      AND payload->>'episodeId'='${run.shelter.kitRevisit.episodeId}'`),
  );
  expect(consolidation.payload).toMatchObject({
    episodeId: run.shelter.kitRevisit.episodeId,
    accessibility: "inaccessible",
  });
  expect(
    await owner.sql(
      `SELECT state FROM clockgrove.consolidation_jobs WHERE consolidation_id='${consolidation.payload.consolidationId}'`,
    ),
  ).toBe("committed");
  // The scripted summary owns the next two slots after native maintenance.
  await owner.replace({ consolidation: "scripted" });
  const cites = [run.guide.reading.episodeId, run.food.depleted![0]!.episodeId];
  const guides = [run.guide.original];
  for (const [index, text] of [
    "Food at the porch can run out.",
    "I took the last portion at the porch, so check before relying on the elder’s advice.",
  ].entries()) {
    await advance(`guide-${index}`);
    console.error("NORTH_STAR_TIMING", Date.now(), "guide start", index);
    const edition = await writeFoodGuide(owner, "fixture.keeper", text, cites);
    console.error("NORTH_STAR_TIMING", Date.now(), "guide end", index);
    expect(edition.version).toBe(index + 1);
    expect(edition.content.split("\n").at(-1)).toBe(
      `${text} [event:${cites[0]}] [event:${cites[1]}] Confidence: 7500/10000; limits: Verify the dish before eating`,
    );
    guides.push(edition);
  }
  expect(guides[1].document_id).not.toBe(guides[0].document_id);
  expect(guides[2].document_id).toBe(guides[1].document_id);
  const jobs = [policy.jobId, ...guides.map((guide) => guide.summary_evidence.consolidationId)];
  expect(
    await owner.sql(`SELECT count(*) FROM clockgrove.consolidation_jobs
    WHERE consolidation_id IN ('${jobs.join("','")}') AND state='committed'
    AND slot=simulation_time/600000 AND policy_version='fixture.north-star-consolidation@1'
    AND manifest->>'beliefPolicyVersion'='fixture.belief@1'`),
  ).toBe("4");
  console.error("NORTH_STAR_TIMING", Date.now(), "remaining faults start");
  await remainingFaults!(cut!);
  console.error("NORTH_STAR_TIMING", Date.now(), "remaining faults end");
  return { ...run, captured: capture!, consolidation, research, policy, guides };
}
