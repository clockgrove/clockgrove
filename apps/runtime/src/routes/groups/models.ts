import { AuthorizationRefusedError } from "@clockgrove/application";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { sha256Hex } from "@clockgrove/kernel";
import { INSPECT_GRANT } from "../../inspector.js";
import { decodeLivingReport, REPORT_ROUTE } from "../../living-reports.js";
import { decodeModelCallSearch } from "../../model-calls.js";
import { decodeModelCostQuery } from "../../model-costs.js";
import { decodeModelRerun, decodeRerunBudget } from "../../model-rerun.js";
import { decodeOwnerWorldQuery } from "../../owner-worlds.js";
import { stringLeaves } from "../../sensitive-text.js";
import { WorldOwnerUnavailableError } from "../../world-commands.js";
import { WORLD_MCP_READ_MAX_ARGUMENT_BYTES } from "../../world-mcp-reads.js";
import { runRead } from "../audited-reads.js";
import { type RouteGroup, route } from "../group.js";
import { playOperation } from "../play.js";
import { jsonResponse, MAX_REQUEST_BYTES, readBoundedText, readMetadata } from "../requests.js";

import { authorizeVisitor } from "../visitor-read.js";

declare module "../group.js" {
  interface RouteBindings {
    livingReport?(
      context: TrustedExecutionContext,
      input: ReturnType<typeof decodeLivingReport>,
    ): Promise<void>;
  }
  interface RouteGroups {
    models: true;
  }
}

/** What model calls cost, and the calls themselves, searched and run again. */
export const modelsRoutes: RouteGroup<"models"> = {
  id: "models",
  routes: [
    playOperation({
      path: REPORT_ROUTE,
      logs: "runtime_action_answered",
      right: { grant: "runtime:world-command", access: "command", watchers: true },
      async handle(server, request, note, right) {
        try {
          let input!: ReturnType<typeof decodeLivingReport>;
          const identified = await server.authenticator.identifyWith(request, async () => {
            // MCP adds scope and outcome fields when forwarding a report. Allow another
            // request's worth of envelope space, but retain words only within the old bound.
            const body = (await readBoundedText(request, 2 * MAX_REQUEST_BYTES)) ?? "";
            input = decodeLivingReport(
              JSON.parse(body),
              new TextEncoder().encode(body).byteLength > WORLD_MCP_READ_MAX_ARGUMENT_BYTES,
            );
            return input.scope;
          });
          const metadata = readMetadata(identified.correlationHeader);
          note.ids = { ...input.scope, ...metadata };
          const context = await authorizeVisitor(server, identified, metadata, right).catch(
            async (error: unknown) => {
              // Entry authorization also accepts command holders, but skips the signed-in
              // player check. Only a town guest with the explicit entry grant can fall back.
              if (!(error instanceof AuthorizationRefusedError)) throw error;
              const entry = await server.authenticator.authorize(
                identified,
                metadata,
                "runtime:private-world-entry",
                right.access,
              );
              if (
                !entry.grants.some((grant) => grant === "runtime:private-world-entry") ||
                entry.grants.some((grant) => grant === "runtime:world-command")
              )
                throw error;
              return entry;
            },
          );
          note.authorization = "authorized";
          const unsafe = server.freeTextSafety(context, note);
          if (unsafe) return unsafe;
          const sensitive = await server.sensitiveText(
            stringLeaves(input.report),
            input.scope,
            context,
            note,
          );
          if (sensitive) return sensitive;
          const texts = input.report.modelCalls.flatMap((call) =>
            call.input ? [call.input.text] : [],
          );
          if ("words" in input.report && input.report.words !== undefined)
            texts.push(input.report.words);
          if (texts.length) {
            const held = await server.personalDetails(texts, input.scope, context, note, request, {
              audience: "private",
            });
            if (held) return held;
          }
          if (!server.bindings.livingReport) throw new WorldOwnerUnavailableError();
          // A retry after staging must submit the command named by the first receipt.
          let leaveId: string | undefined;
          if ("act" in input && input.act === "leave" && input.status === "departing") {
            const { tenantId, worldId, timelineId, spaceId } = input.scope;
            const key = [
              tenantId,
              worldId,
              timelineId,
              spaceId,
              context.principalId,
              input.report.reportId.toLowerCase(),
            ];
            leaveId = `leave-${sha256Hex(new TextEncoder().encode(JSON.stringify(key)))}`;
            input.commandId = leaveId;
          }
          await server.bindings.livingReport(context, input);
          note.outcome = "committed";
          return jsonResponse({ reportId: input.report.reportId, leaveId }, 200);
        } catch (error) {
          return server.worldCommandFailure(note, error, true, true);
        }
      },
    }),
    route({
      path: "/v1/runtime/private-worlds/inspect",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT, access: "read" },
      handle: (server, request, note, right) =>
        runRead(
          server,
          request,
          note,
          right,
          decodeOwnerWorldQuery,
          server.bindings.runs?.ownerWorlds,
        ),
    }),
    route({
      path: "/v1/runtime/model-costs/query",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT, access: "read" },
      handle: (server, request, note, right) =>
        runRead(
          server,
          request,
          note,
          right,
          decodeModelCostQuery,
          server.bindings.runs?.modelCosts,
        ),
    }),
    route({
      path: "/v1/runtime/model-calls/search",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT, access: "read" },
      handle: (server, request, note, right) =>
        runRead(
          server,
          request,
          note,
          right,
          decodeModelCallSearch,
          server.bindings.runs?.modelCalls,
        ),
    }),
    route({
      path: "/v1/runtime/model-calls/rerun",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT, access: "read" },
      handle: (server, request, note, right) =>
        // Bound decoded JSON memory while allowing a manifest and inline provisioning byte arrays.
        runRead(
          server,
          request,
          note,
          right,
          decodeModelRerun,
          server.bindings.runs?.rerun,
          8 * 1024 * 1024,
        ),
    }),
    route({
      path: "/v1/runtime/model-calls/rerun-budget",
      logs: "causal_chain_inspection_answered",
      right: { grant: INSPECT_GRANT },
      handle: (server, request, note, right) =>
        runRead(
          server,
          request,
          note,
          right,
          decodeRerunBudget,
          server.bindings.runs?.rerunBudget,
          64 * 1024,
        ),
    }),
  ],
};
