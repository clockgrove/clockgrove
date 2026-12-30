import {
  AuthorizationRefusedError,
  BranchRefusedError,
  ForkRefusedError,
  type ForkRequest,
  PAIRED_FIXTURE_INPUT,
} from "@clockgrove/application";
import {
  type BrowserScope,
  decodeCreatePreviewPair,
  decodePairedPreviewAdvance,
  decodePreviewActivityRequest,
  decodePreviewDecisionComparison,
  decodePreviewRuleExperiment,
  type PairedPreviewAdvanceRequest,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { ConversationRefusedError, lastTalkFrame } from "../../conversations.js";
import { INSPECT_GRANT, OBSERVE_GRANT } from "../../inspector.js";
import type { RuntimeOwnerBindings } from "../../worker.js";
import { closeCopyInput, copyPointInput, historicalFork } from "../../world-copy.js";
import { runRead } from "../audited-reads.js";
import { type GrantRight, type RouteGroup, type RouteServer, route } from "../group.js";
import {
  BodyTooLargeError,
  entryRefusal,
  holdsOperateGrant,
  jsonResponse,
  ownerInterrupted,
  type RequestNote,
  readBoundedText,
  refusal,
} from "../requests.js";

declare module "../group.js" {
  interface RouteBindings {
    readonly copyPoint?: (commandId: string, parent: TrustedExecutionContext) => Promise<string>;
    readonly closeCopy?: (
      child: BrowserScope["timelineId"],
      parent: TrustedExecutionContext,
    ) => Promise<void>;
    readonly forkAt?: (
      input: ForkRequest,
      parent: TrustedExecutionContext,
    ) => Promise<BrowserScope["timelineId"]>;
  }
  interface RouteGroups {
    previews: true;
  }
}

/** Preview pairs: forked, run forward, compared and followed. */
export const previewsRoutes: RouteGroup<"previews"> = {
  id: "previews",
  routes: [
    route({
      path: "/v1/runtime/previews/experiments",
      logs: "world_command_answered",
      right: { grant: "runtime:world-author" },
      handle: (server, request, note, right) =>
        previewCommand(server, request, note, right, "experiment"),
    }),
    route({
      path: "/v1/runtime/previews/point",
      logs: "world_command_answered",
      right: { grant: "runtime:world-copy" },
      handle: (server, request, note, right) =>
        previewCommand(server, request, note, right, "point"),
    }),
    route({
      path: "/v1/runtime/previews/close",
      logs: "world_command_answered",
      right: { grant: "runtime:world-copy" },
      handle: (server, request, note, right) =>
        previewCommand(server, request, note, right, "close"),
    }),
    route({
      path: "/v1/runtime/previews/fork",
      logs: "world_command_answered",
      right: { grant: "runtime:world-copy" },
      handle: (server, request, note, right) =>
        previewCommand(server, request, note, right, "historical"),
    }),
    route({
      path: "/v1/runtime/previews/fork-pair",
      logs: "world_command_answered",
      right: { grant: "runtime:world-author" },
      handle: (server, request, note, right) =>
        previewCommand(server, request, note, right, "fork"),
    }),
    route({
      path: "/v1/runtime/previews/fast-forward",
      logs: "world_command_answered",
      right: { grant: "runtime:world-author" },
      handle: (server, request, note, right) =>
        previewCommand(server, request, note, right, "advance"),
    }),
    route({
      path: "/v1/runtime/previews/compare",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT },
      handle: previewComparison,
    }),
    route({
      path: "/v1/runtime/previews/activity",
      logs: "scene_observation_answered",
      right: { grant: INSPECT_GRANT },
      handle: (server, request, note, right) =>
        runRead(
          server,
          request,
          note,
          right,
          decodePreviewActivityRequest,
          server.bindings.previewActivity,
        ),
    }),
  ],
};

class PairedTurnInterruptedError extends Error {}

function previewComparison(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  return server.audited(request, note, {
    decode: decodePreviewDecisionComparison,
    invalid: "invalid_inspection_request",
    port: server.bindings.previewComparison,
    right,
    // Ten 1 KiB IDs can occupy six bytes per byte when JSON-escaped.
    maxBodyBytes: 64 * 1024,
    seed: () => crypto.randomUUID(),
    ids: (input) => ({ ...input.scope }),
    answer: (view) => {
      note.outcome = "read";
      return jsonResponse(view);
    },
    refuse: (error) =>
      error instanceof BranchRefusedError
        ? refusal(note, error.code, 409)
        : entryRefusal(note, error),
    unavailable: "inspector_unavailable",
    failed: ["inspection_failed", "causal_chain_inspection_failed"],
  });
}

async function previewCommand(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
  operation: "point" | "close" | "historical" | "fork" | "advance" | "experiment",
): Promise<Response> {
  try {
    let body: unknown;
    const identified = await server.authenticator.identifyWith(
      request,
      async () => {
        const text = await readBoundedText(request, 64 * 1024);
        if (text === undefined) throw new BodyTooLargeError();
        body = JSON.parse(text);
        return body;
      },
      note.inspection,
    );
    const input =
      operation === "point"
        ? copyPointInput(body)
        : operation === "close"
          ? closeCopyInput(body)
          : operation === "historical"
            ? historicalFork(body)
            : operation === "experiment"
              ? decodePreviewRuleExperiment(body)
              : operation === "fork"
                ? decodeCreatePreviewPair(body)
                : decodePairedPreviewAdvance(body);
    note.inspection?.select(input);
    const common = {
      ...identified,
      commandId:
        "commandId" in input
          ? input.commandId
          : "branchTimelineId" in input
            ? input.branchTimelineId
            : "request" in input
              ? input.request.forkRequestId
              : "pairId" in input
                ? input.pairId
                : "originalRunId" in input
                  ? input.originalRunId
                  : input.runId,
    };
    const metadata = server.authenticator.metadata(common);
    const parent = await server.authenticator.authorize(common, metadata, right.grant);
    note.authorization = "authorized";
    note.operator = holdsOperateGrant(parent);
    note.ids = {
      ...input.scope,
      requestId: metadata.requestId,
      correlationId: metadata.correlationId,
    };
    if ("commandId" in input) {
      if (!server.bindings.copyPoint) return refusal(note, "owner_unavailable", 503);
      const journalPosition = await server.bindings.copyPoint(input.commandId, parent);
      note.outcome = "committed";
      return jsonResponse({ journalPosition });
    }
    if ("branchTimelineId" in input) {
      if (!server.bindings.closeCopy) return refusal(note, "owner_unavailable", 503);
      await server.bindings.closeCopy(input.branchTimelineId, parent);
      note.outcome = "committed";
      return jsonResponse({ ...input.scope, timelineId: input.branchTimelineId });
    }
    if ("request" in input) {
      if (!server.bindings.forkAt) return refusal(note, "owner_unavailable", 503);
      const timelineId = await server.bindings.forkAt(input.request, parent);
      if (note.inspection) note.inspection.copyId = timelineId;
      note.outcome = "committed";
      return jsonResponse({ ...input.scope, timelineId });
    }
    if ("pairId" in input) {
      if (!server.bindings.forkPreviewPair) return refusal(note, "owner_unavailable", 503);
      const handles = await server.bindings.forkPreviewPair(input, parent);
      note.outcome = "committed";
      return jsonResponse(handles);
    }
    const participant = (timelineId: BrowserScope["timelineId"]) =>
      server.authenticator.authorize(
        { ...common, scope: { ...input.scope, timelineId } },
        metadata,
        "runtime:world-command",
        "command",
      );
    if (!server.bindings.fastForwardPreview) return refusal(note, "owner_unavailable", 503);
    let advance: PairedPreviewAdvanceRequest;
    let experiment:
      | Awaited<ReturnType<NonNullable<RuntimeOwnerBindings["preparePreviewExperiment"]>>>
      | undefined;
    if ("originalRunId" in input) {
      if (!server.bindings.preparePreviewExperiment) return refusal(note, "owner_unavailable", 503);
      experiment = await server.bindings.preparePreviewExperiment(input, parent);
      advance = experiment.advance;
    } else advance = input;
    const control = await participant(advance.controlTimelineId);
    const preview = await participant(advance.previewTimelineId);
    let runFixture: import("../../preview-fast-forward.js").RunPairedFixture | undefined;
    const fixture = advance.fixtureTurn;
    if (fixture) {
      const stores = server.bindings.conversations;
      const owners = server.bindings.turns;
      if (!stores || !owners) return refusal(note, "owner_unavailable", 503);
      const side = async (role: "control" | "preview") => {
        const timelineId =
          role === "control" ? advance.controlTimelineId : advance.previewTimelineId;
        const sessionId = role === "control" ? fixture.controlSessionId : fixture.previewSessionId;
        const scope = { ...advance.scope, timelineId };
        const context = await server.authenticator.authorize(
          { ...common, scope },
          metadata,
          OBSERVE_GRANT,
          "conversation",
        );
        if (
          !context.personaId ||
          !context.privacyCeiling.allowedCategories.includes("conversation")
        )
          throw new AuthorizationRefusedError("scoped conversation required");
        const safety = server.freeTextSafety(context, note);
        if (safety) return safety;
        const participant = {
          ...context,
          personaId: context.personaId,
          sourceIdentityAssertion: {
            kind: "authenticated_session" as const,
            subject: identified.identity.externalIdentityId,
          },
        };
        if (
          (await stores((store) => store.actorOf(participant, scope, sessionId))) !==
          fixture.actorId
        )
          throw new AuthorizationRefusedError("scoped conversation required");
        return async (runKey: string) => {
          const last = await lastTalkFrame(
            await owners.talk(fixture.actorId, participant, context, {
              scope,
              sessionId,
              messageId: "preview-fixture:" + runKey,
              text: PAIRED_FIXTURE_INPUT,
              previewFixtureRunKey: runKey,
            }),
          );
          if (!last || last.type === "delta" || last.type === "tool")
            throw new PairedTurnInterruptedError();
          if (last.type === "refused") throw new BranchRefusedError("branch_run_conflict");
          const admission = await stores(
            (store) =>
              store.fixtureAdmission?.(participant, scope, sessionId, runKey) ??
              Promise.resolve(undefined),
          );
          if (!admission) throw new BranchRefusedError("branch_run_conflict");
          return admission;
        };
      };
      const unchanged = await side("control");
      if (unchanged instanceof Response) return unchanged;
      const changed = await side("preview");
      if (changed instanceof Response) return changed;
      runFixture = (role, key) => (role === "control" ? unchanged : changed)(key);
    }
    const result = await server.bindings.fastForwardPreview(
      advance,
      parent,
      [control, preview],
      runFixture,
    );
    if (experiment) {
      note.outcome = "committed";
      return jsonResponse({ ...experiment.evidence, result });
    }
    note.outcome = "committed";
    return jsonResponse(result);
  } catch (error) {
    if (error instanceof PairedTurnInterruptedError || ownerInterrupted(error)) {
      note.outcome = "unavailable";
      return jsonResponse({ error: "turn_interrupted" }, 503);
    }
    if (error instanceof ConversationRefusedError)
      return refusal(note, "authorization_refused", 403);
    if (error instanceof ForkRefusedError) {
      note.outcome = "refused";
      return jsonResponse({ error: error.code }, 409);
    }
    if (error instanceof BodyTooLargeError) return refusal(note, "invalid_world_command", 413);
    return server.worldCommandFailure(note, error, true);
  }
}
