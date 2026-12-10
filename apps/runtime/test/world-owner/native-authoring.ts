import {
  type AuthoringWorkflowEvent,
  decodeCanonicalNode,
  encodeCanonicalNode,
} from "@clockgrove/application";
import { type AuthorityDecision, decodeBrowserScope, decodeOpaqueId } from "@clockgrove/contracts";
import { worldRegistryIdentity, worldRuleCommandEffects } from "@clockgrove/kernel";
import {
  createModelGateway,
  InMemoryModelBudget,
  ScriptedDecider,
} from "@clockgrove/model-gateway";
import { PostgreSqlAuthoringWorkflowStore } from "@clockgrove/persistence";
import { compileAuthoringRequest } from "../../src/authoring-compiler.js";
import { resumeAuthoringWorkflow } from "../../src/authoring-workflow.js";
import {
  admitCompilerAuthoringWorkflow,
  admitNativeAuthoringWorkflow,
  PostgreSqlAuthoringWorkflowEffects,
  resumeNativeAuthoringWorkflow,
} from "../../src/authoring-workflow-effects.js";
import { composeRuntime, type RuntimeEnvironment } from "../../src/cloudflare-entry.js";
import { withHyperdrivePostgreSqlClient } from "../../src/hyperdrive-postgres.js";
import { TrustedRuntimeRequestAuthenticator } from "../../src/trusted-composition.js";
import { AuthoringWorkflow } from "../../src/workflows.js";

/** The harness only supplies interruption controls; all effects and author admission are native. */
export async function nativeAuthoring(
  request: Request,
  env: RuntimeEnvironment,
): Promise<Response> {
  const author =
    new URL(request.url).pathname === "/authoring/system-step"
      ? undefined
      : await new TrustedRuntimeRequestAuthenticator(
          composeRuntime(env).authentication,
        ).authenticate(request);
  const body = (await request.json()) as Record<string, unknown>;
  const scope = decodeBrowserScope({
    tenantId: body.tenantId,
    worldId: body.worldId,
    timelineId: body.timelineId,
    spaceId: body.spaceId,
  });
  const key = {
    tenantId: scope.tenantId,
    applicationRunId: decodeOpaqueId(body.applicationRunId, "RunId"),
  };
  const auth = {
    tenantId: scope.tenantId,
    principalId: decodeOpaqueId(`system:world:${scope.worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
  };
  const wall = BigInt(body.now as string);
  return withHyperdrivePostgreSqlClient(env.HYPERDRIVE!.connectionString, (client) =>
    withHyperdrivePostgreSqlClient(env.HYPERDRIVE!.connectionString, async (effectsClient) => {
      const store = new PostgreSqlAuthoringWorkflowStore(client);
      const compilerGateway = () =>
        createModelGateway({
          aliases: [
            {
              alias: "authoring.compiler",
              policyVersion: "fixture@1",
              routes: [
                {
                  id: "compiler/scripted",
                  provider: "scripted",
                  model: "pinned@1",
                  credential: null,
                  priceUsdPerMTok: { input: 0, output: 0 },
                },
              ],
              maxInputTokens: 1000000,
              maxOutputTokens: 1000000,
              timeouts: { firstByteMs: 30000, idleMs: 30000, totalMs: 30000 },
            },
          ],
          adapters: {
            scripted: new ScriptedDecider(
              {},
              { "compiler/scripted": { [body.request as string]: body.output as string } },
            ),
          },
          budget: new InMemoryModelBudget(() => 1000),
          accounting: { record: () => {} },
        });
      const compiler = () => ({
        gateway: compilerGateway(),
        alias: "authoring.compiler",
        commandCatalog: {
          commands: worldRegistryIdentity().commands.map(([type, version]) => ({ type, version })),
          commandEffects: worldRuleCommandEffects(),
        },
      });
      let result: unknown;
      switch (new URL(request.url).pathname) {
        case "/authoring/compile": {
          result = await compileAuthoringRequest({
            client: effectsClient,
            author: author!,
            scope,
            gateway: compilerGateway(),
            alias: "authoring.compiler",
            runId: key.applicationRunId,
            request: body.request as string,
            commandCatalog: {
              commands: worldRegistryIdentity().commands.map(([type, version]) => ({
                type,
                version,
              })),
              commandEffects: worldRuleCommandEffects(),
            },
          });
          break;
        }
        case "/authoring/run":
          result = await new AuthoringWorkflow().run(
            { ...key, worldId: scope.worldId },
            {
              store,
              client: effectsClient,
              membership: composeRuntime(env).authentication.world,
              now: () => wall,
              compiler: compiler(),
            },
          );
          break;
        case "/authoring/register-compiler":
          result = await admitCompilerAuthoringWorkflow(
            store,
            auth,
            key.applicationRunId,
            author!,
            scope,
            body.request as string,
            wall,
          );
          break;
        case "/authoring/register":
          result = await admitNativeAuthoringWorkflow(
            store,
            effectsClient,
            auth,
            key.applicationRunId,
            author!,
            scope,
            decodeCanonicalNode(body.changeset as never),
            wall,
            body.needsAnswers === true,
          );
          break;
        case "/authoring/decide":
          result = await new AuthoringWorkflow().decide(
            { ...key, worldId: scope.worldId },
            {
              store,
              client: effectsClient,
              membership: composeRuntime(env).authentication.world,
              now: () => wall,
              compiler: compiler(),
            },
            {
              authorization: author!,
              eventId: body.eventId as string,
              event: body.event as never,
              decision: body.decision as AuthorityDecision,
              ...(body.payload === undefined ? {} : { payload: body.payload as never }),
            },
          );
          break;
        case "/authoring/event":
          await store.submitEvent(
            author!,
            key,
            body.eventId as string,
            body.event as Extract<
              AuthoringWorkflowEvent,
              { type: "answers" | "review" | "confirmation" | "cancel" }
            >,
            body.decision as AuthorityDecision,
            wall,
            body.payload as never,
          );
          result = (await store.read(auth, key)).snapshot;
          break;
        case "/authoring/prepare": {
          const record = await store.read(auth, key);
          result = await new PostgreSqlAuthoringWorkflowEffects(
            effectsClient,
            auth,
            record,
            author!,
          ).preparation(record.snapshot);
          break;
        }
        case "/authoring/interrupt": {
          const record = await store.read(auth, key);
          const native = new PostgreSqlAuthoringWorkflowEffects(
            effectsClient,
            auth,
            record,
            author!,
            compiler(),
          );
          const interrupted = new Proxy(native, {
            get(target, property) {
              const value = Reflect.get(target, property);
              if (typeof value !== "function") return value;
              return async (...args: unknown[]) => {
                const result = await value.apply(target, args);
                if (property === body.effect) throw new Error("lost native effect acknowledgement");
                return result;
              };
            },
          });
          result = await resumeAuthoringWorkflow(store, auth, key, wall, interrupted);
          break;
        }
        default:
          result = await resumeNativeAuthoringWorkflow(
            store,
            effectsClient,
            auth,
            key,
            wall,
            composeRuntime(env).authentication.world,
            compiler(),
          );
      }
      return Response.json(encodeCanonicalNode(result));
    }),
  ).catch((error: unknown) =>
    Response.json(
      {
        error: String(error),
        code: (error as { code?: string }).code,
        stack: (error as Error).stack,
      },
      { status: 500 },
    ),
  );
}
