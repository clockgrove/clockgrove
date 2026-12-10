import {
  type AuthoringWorkflowSnapshot,
  type AuthoringWorkflowState,
  decodeCanonicalNode,
  encodeCanonicalNode,
} from "@clockgrove/application";
import { decodeBrowserScope } from "@clockgrove/contracts";
import { expect } from "vitest";
import { authoringPhysicalState, enablePreviewInspection, rainSeed } from "./authoring.js";
import type { NativeWorldOwner } from "./native-harness.js";

export const nonterminalAuthoringStates = [
  "requested",
  "compiling",
  "clarification_wait",
  "validating",
  "preview_creating",
  "preview_applying",
  "preview_ready",
  "review_wait",
  "rebasing",
  "promotion_wait",
  "promoting",
] as const;

export async function nativeAuthoringFixture(
  owner: NativeWorldOwner,
  run: string,
  needsAnswers = false,
  edit?: object,
) {
  await enablePreviewInspection(owner);
  const scope = decodeBrowserScope(owner.scope);
  const original = await authoringPhysicalState(owner, scope, scope.timelineId);
  const partitionId = await owner.sql(
    `SELECT partition_id FROM clockgrove.partition_states WHERE timeline_id='${scope.timelineId}' AND space_id='${scope.spaceId}'`,
  );
  let wall = 100n;
  const raw = (route: string, more: object = {}) =>
    owner.request(`/authoring/${route}`, {
      ...scope,
      applicationRunId: run,
      commandId: `${run}:${route}:${wall}`,
      now: String(wall++),
      ...more,
    });
  const call = async (route: string, more: object = {}) => {
    const result = await raw(route, more);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    return decodeCanonicalNode(result.body as never) as AuthoringWorkflowSnapshot;
  };
  const changeset = {
    changesetId: run,
    intentSummary: "Author the requested physical change.",
    requiredGrants: [{ grant: "world.author.resources" }],
    operations: [rainSeed(2500)],
    ...edit,
    source: { kind: "hand-authored", authorRef: "principal-runtime" },
    base: { timelineId: scope.timelineId, heads: [{ partitionId, revision: original.revision }] },
    assumptions: [],
    questions: [],
    expectedEffects: [],
    risks: [],
    compiler: { name: "hand", version: "1" },
  };
  let snapshot = await call("register", {
    changeset: encodeCanonicalNode(changeset),
    needsAnswers,
  });
  const event = async (
    type: "answers" | "review" | "confirmation" | "cancel",
    payload?: object,
    extra: object = {},
    at?: bigint,
    drive = false,
  ) => {
    const id = `${run}-${type}`,
      action = `authoring:${run}:${id}`;
    return (snapshot = await call(drive ? "decide" : "event", {
      eventId: id,
      event: {
        type,
        decisionId: id,
        ...(type === "review" ? { accepted: true } : {}),
        ...(type === "answers" ? { changesetHash: snapshot.evidence.changesetHash } : {}),
        ...extra,
      },
      payload,
      ...(at === undefined ? {} : { now: String(at) }),
      decision: {
        version: 1,
        authorityDecisionId: id,
        ...scope,
        commandId: id,
        actionId: action,
        outcome: "allow",
        attribution: { effectiveActorId: "principal-runtime", causalRootActionId: action },
        inputs: { principalId: "principal-runtime", grants: ["runtime:world-author"] },
      },
    }));
  };
  const decide = (type: Parameters<typeof event>[0], payload?: object) =>
    event(type, payload, {}, undefined, true);
  const decision = async () => {
    if (snapshot.state === "clarification_wait") await event("answers");
    else if (snapshot.state === "review_wait") await event("review");
    else if (snapshot.state === "promotion_wait") {
      const plan = (await call("prepare")) as unknown as { operationsHash: string };
      await event("confirmation", {
        answers: [],
        confirmation: { decision: "confirm", operationsHash: plan.operationsHash },
      });
    }
  };
  const step = async (more: object = {}) => (snapshot = await call("step", more));
  const reach = async (state: AuthoringWorkflowState) => {
    while (snapshot.state !== state) {
      await decision();
      await step();
      if (
        ["completed", "cancelled", "failed", "expired", "rejected", "conflicted"].includes(
          snapshot.state,
        ) &&
        snapshot.state !== state
      )
        throw new Error(`workflow ended ${snapshot.state} before ${state}`);
    }
    return snapshot;
  };
  const truth = (sql: string) => owner.sql(sql.replaceAll("$RUN", run));
  return {
    scope,
    original,
    call,
    raw,
    step,
    reach,
    decision,
    event,
    decide,
    truth,
    get snapshot() {
      return snapshot;
    },
  };
}
