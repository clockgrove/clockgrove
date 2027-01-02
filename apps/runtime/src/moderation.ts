import { AuthorizationRefusedError } from "@clockgrove/application";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { z } from "@clockgrove/model-gateway";
import type { PostgreSqlVisitorModeration } from "@clockgrove/persistence";
import { observeVisitorReport } from "./engine-telemetry.js";
import type { reportEvidence } from "./report-evidence.js";
import type { RuntimeScope } from "./types.js";
import { worldAuthorization } from "./world-commands.js";

export class UnusableReportMoment extends AuthorizationRefusedError {}

const text = z.string().min(1);
const scope = z.strictObject({
  version: z.literal(1),
  tenantId: text,
  worldId: text,
  timelineId: text,
  spaceId: text,
});
const words = text.max(500).optional();
const id = text.regex(/^[1-9]\d{0,18}$/u);
const page = scope.extend({ afterId: text.regex(/^\d{1,19}$/u).optional() });

export const moderationInputs = {
  report: scope.extend({
    personId: text,
    eventId: text.optional(),
    note: words,
    requestId: text.max(64),
  }),
  notices: page,
  reports: page.extend({ history: z.boolean().optional() }),
  latest: scope,
  decide: scope.extend({
    id,
    action: z.enum(["warn", "mute", "remove", "dismiss"]),
    reason: words,
  }),
  undo: scope.extend({ id }),
};

export type ModerationOperation = keyof typeof moderationInputs;
export type ModerationRequest = {
  [K in ModerationOperation]: { operation: K; input: z.infer<(typeof moderationInputs)[K]> };
}[ModerationOperation];

export async function moderate(
  store: PostgreSqlVisitorModeration,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
  request: ModerationRequest,
  evidence: (target: Parameters<typeof reportEvidence>[5]) => ReturnType<typeof reportEvidence>,
) {
  const authorization = worldAuthorization(context);
  const { worldId } = scope;
  switch (request.operation) {
    case "report": {
      const { personId, eventId, note, requestId } = request.input;
      const found = await evidence({ personId, ...(eventId && { eventId }) });
      await store.report(
        authorization,
        worldId,
        personId,
        found.eventId ?? null,
        note ?? null,
        found.evidence,
        requestId,
        () => observeVisitorReport(worldId),
      );
      return { received: true, private: true };
    }
    case "notices":
      return {
        notices: await store.notices(authorization, worldId, request.input.afterId),
        private: true,
      };
    case "reports":
      return {
        reports: request.input.history
          ? await store.queue(authorization, worldId, request.input.afterId)
          : await store.reports(authorization, worldId, request.input.afterId),
      };
    case "latest":
      return { latest: await store.latestReport(authorization, worldId) };
    case "decide": {
      const { id, action, reason } = request.input;
      await store.act(authorization, worldId, id, action, reason ?? null);
      return { done: true };
    }
    case "undo":
      await store.undo(authorization, worldId, request.input.id);
      return { done: true };
  }
}
