import type { RuntimeAuthorizationContext, VisitorWordsMenu } from "@clockgrove/application";
import {
  AiSdkDecisionAdapter,
  aliasesThroughGateway,
  createModelGateway,
  type DecisionAdapter,
  type DecisionAliasDefinition,
  type DecisionCallRecord,
  decisionAliasThroughGateway,
  type ModelAliasDefinition,
  type ModelGateway,
  planVisitorRefereeCall,
  privateRefereeAlias,
  type VisitorRefereeRequest,
  visitorRefereeDecision,
} from "@clockgrove/model-gateway";
import {
  type PostgreSqlClient,
  type RefereeVisitor,
  reserveRefereeModelCallResult,
} from "@clockgrove/persistence";
import { type ActorModelKeys, actorGateway, actorModelConfiguration } from "./actor-model.js";
import { worldModelGateway } from "./model-gateway-choice.js";
import { modelSafetyIdentifier } from "./model-safety-identifier.js";

interface ScriptedRefusal {
  readonly code: "referee-off" | "referee-budget" | "referee-unavailable";
  readonly reason: string;
}

interface RefereeModel {
  readonly gateway: ModelGateway | ((action: string) => ModelGateway | ScriptedRefusal | undefined);
  readonly alias: ModelAliasDefinition;
  /** Picks one act for words that name no thing; without it, such words are unavailable. */
  readonly words?: WordsModel;
}

type Asked = NonNullable<ReturnType<typeof visitorRefereeDecision>>;

/** Takes the record of a words call, which the attempt keeps with its ruling. */
type Keep = (record: DecisionCallRecord) => void;

interface WordsModel {
  readonly alias: DecisionAliasDefinition;
  gateway(
    action: string,
    decision: Asked,
    keep: Keep,
  ): Pick<ModelGateway, "decide"> | ScriptedRefusal | undefined;
}

/** The words step's gateway: a private game's decision step, whose one call goes to `keep`. */
export function wordsGateway(
  alias: DecisionAliasDefinition,
  adapter: DecisionAdapter,
  keep: Keep,
  safetyIdentifier?: ReturnType<typeof modelSafetyIdentifier>,
) {
  return createModelGateway({
    aliases: [],
    adapters: {},
    decisionAliases: [alias],
    decisionAdapters: { [alias.route.provider]: adapter },
    // The world's referee allowance is reserved before each call; the alias bounds one call.
    budget: { reserve: (scope, microusd) => ({ scope, microusd }), settle: () => undefined },
    accounting: {
      record() {
        throw new Error("the words step only decides");
      },
      recordDecision: keep,
    },
    ...(safetyIdentifier && { safetyIdentifier }),
  });
}

let localReferee: RefereeModel | undefined;

/** Installed only by the local worker entry, before it starts handling calls. */
export function installLocalReferee(model: RefereeModel) {
  localReferee = model;
}

export function refereeModel(keys: ActorModelKeys): RefereeModel | undefined {
  if (localReferee) return localReferee;
  const gateway = actorGateway(keys);
  if (!gateway) return undefined;
  const configuration = actorModelConfiguration(keys.WORLD_MODEL_CONFIG);
  const choice = worldModelGateway(keys);
  const alias = aliasesThroughGateway(configuration.aliases, choice.name).find(
    (item) => item.alias === configuration.alias,
  );
  const primary = alias?.routes[0];
  if (!alias || !primary) return undefined;
  // A referee call cannot fall back to another route with a different credential.
  if (
    (primary.provider === choice.provider &&
      primary.credential === choice.credential &&
      choice.key) ||
    (choice.name === "vercel" &&
      primary.provider === "anthropic" &&
      primary.credential === "ANTHROPIC_API_KEY" &&
      keys.ANTHROPIC_API_KEY)
  )
    return {
      gateway,
      alias,
      ...(choice.key && {
        words: hostedWords(choice, keys.RUNTIME_SIGNING_SECRET),
      }),
    };
  return undefined;
}

function hostedWords(
  choice: ReturnType<typeof worldModelGateway>,
  signingSecret: string | undefined,
): WordsModel {
  const alias = decisionAliasThroughGateway(
    privateRefereeAlias({ alias: "shared.referee" }),
    choice.name,
  );
  const adapter = new AiSdkDecisionAdapter(choice.credentials);
  const safetyIdentifier = modelSafetyIdentifier(signingSecret);
  return {
    alias,
    gateway: (_action, _decision, keep) => wordsGateway(alias, adapter, keep, safetyIdentifier),
  };
}

type WordsRequest = VisitorRefereeRequest & { readonly menu: VisitorWordsMenu };

/**
 * A player's words and every act open to them as one closed choice, by the private game's own step.
 * The act picked comes back as its place in the list, so nothing the model says reaches a command.
 */
function wordsCall(model: WordsModel, request: WordsRequest) {
  const { menu, offers = [], conditions = [], action, spaceId } = request;
  const { acts, ...scene } = menu;
  const decision = visitorRefereeDecision(
    {
      action,
      conditions,
      scene,
      offers: [
        ...offers.map((offer) =>
          offer.kind === "found" || offer.kind === "mark"
            ? offer
            : ({
                kind: "act",
                act: offer,
                says:
                  offer.kind === "kill"
                    ? `try to end the life of ${offer.targetId} with ${offer.toolId}, only when that is plainly meant and plausible`
                    : `try to break ${offer.targetId} with ${offer.toolId}, only when that is plainly meant and plausible`,
              } as const),
        ),
        ...acts.map(({ act, says }, index) => ({
          kind: "act" as const,
          act,
          says,
          offer: index,
        })),
      ],
    },
    model.alias.maxInputBytes,
  );
  if (!decision) return undefined;
  let kept: DecisionCallRecord | undefined;
  const gateway = model.gateway(action, decision, (record) => {
    kept = record;
  });
  if (!gateway || "code" in gateway) return gateway;
  const { tenantId, worldId, principalId, personaId, callId } = request;
  return {
    ceilingMicrousd: model.alias.maxCostMicrousd,
    async send(signal?: AbortSignal) {
      const result = await gateway.decide(
        {
          alias: model.alias.alias,
          callId,
          attribution: {
            tenantId,
            worldId,
            principalId,
            personaId,
            actorId: null,
            audience: { kind: "space", id: spaceId },
          },
          state: decision.state,
          question: decision.question,
          spendFor: "referee",
        },
        signal,
      );
      const record = kept ?? result.record;
      if (result.status !== "completed") return { ...result, record };
      const picked = decision.proposal(result.value.label);
      // An answer outside the list is no answer.
      if (!picked) return { status: "failed", code: "invalid_output", record } as const;
      const proposal =
        picked.kind !== "act"
          ? picked
          : "offer" in picked
            ? { kind: "act", offer: picked.offer }
            : picked.act;
      return { status: "completed", record, value: { proposal } } as const;
    },
  };
}

function strikeCall(model: RefereeModel | undefined, request: VisitorRefereeRequest) {
  const gateway =
    typeof model?.gateway === "function" ? model.gateway(request.action) : model?.gateway;
  if (gateway && "code" in gateway) return gateway;
  return model && gateway && planVisitorRefereeCall(gateway, model.alias, request);
}

/** The command owner supplies the prepared request and a separate reservation client. */
export async function dispatchVisitorReferee(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  visitor: RefereeVisitor & { readonly anchor?: string },
  prepared: {
    readonly request: VisitorRefereeRequest & { readonly menu?: VisitorWordsMenu };
    readonly timelineId: string;
    readonly partitionId: string;
  },
  model: RefereeModel | undefined,
  signal?: AbortSignal,
) {
  const { request } = prepared;
  if (
    authorization.tenantId !== request.tenantId ||
    authorization.principalId !== request.principalId ||
    visitor.worldId !== request.worldId ||
    visitor.timelineId !== prepared.timelineId ||
    visitor.partitionId !== prepared.partitionId ||
    // Membership belongs to the routed partition. The visitor can move among its pack spaces.
    (visitor.anchor ?? visitor.spaceId) !== request.spaceId ||
    visitor.personaId !== request.personaId
  )
    return { ok: false, reason: "This action is outside your current visit." } as const;
  const unavailable = {
    ok: false,
    reason: "The referee is unavailable for this action.",
  } as const;
  const { menu } = request;
  const call = menu
    ? model?.words && wordsCall(model.words, { ...request, menu })
    : strikeCall(model, request);
  if (!call) return unavailable;
  if ("code" in call) return { ok: false, ...call } as const;
  // As for actor steps, count even a free route against the owner's limit.
  const ceiling = Math.max(1, Math.ceil(call.ceilingMicrousd));
  const code = await reserveRefereeModelCallResult(client, authorization, visitor, ceiling);
  if (code === "referee-off")
    return { ok: false, code, reason: "The referee is off for this game." } as const;
  if (code === "referee-budget")
    return { ok: false, code, reason: "The referee has no budget left for this action." } as const;
  if (code !== "admitted") return unavailable;
  return { ok: true, reply: await call.send(signal) } as const;
}
