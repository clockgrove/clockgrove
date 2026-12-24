// A hosted private game's referee: the player's own words ruled through the world's gateway, each
// call usage-admitted first, as its characters' talk is (issue 1952).
import {
  AiSdkDecisionAdapter,
  createModelGateway,
  type DecisionAdapter,
  type DecisionCallRecord,
  decisionAliasThroughGateway,
  type ModelAccountingSink,
  privateRefereeAlias,
  visitorRefereeDecision,
} from "@clockgrove/model-gateway";
import type { RefereeMenu, RefereeRuling } from "@clockgrove/simulator";
import { NO_CALL, type TalkUsage } from "./character-talk.js";
import type { WorldModelGateway } from "./model-gateway-choice.js";
import type { RefereePort } from "./private-games.js";
import type { SpendAdmission } from "./usage-admission.js";

export interface HostedRefereeOptions {
  readonly scope: { readonly tenantId: string; readonly worldId: string };
  /** The world's chosen gateway and its key (`worldModelGateway`); without a key, models are off. */
  readonly gateway: Pick<WorldModelGateway, "name" | "key" | "credentials">;
  /** Usage admission for one call, as the world's system principal (source `private_referee`). */
  readonly admit: (call: string) => Promise<SpendAdmission>;
  /** Releases an admitted call's hold and adds what it used to the world's tallies. */
  readonly settle: (call: string, usage: TalkUsage) => void;
  /** Where each call's record goes (the world's model-call accounting). */
  readonly accounting: ModelAccountingSink;
  /** Replaces the gateway's decision adapter (tests). */
  readonly adapter?: DecisionAdapter;
}

/** What one decision call used: nothing when it never reached the provider. */
function decisionUsage(record: DecisionCallRecord): TalkUsage {
  if (!record.providerCalled) return NO_CALL;
  return { calls: 1, inputTokens: record.inputTokens, outputTokens: record.outputTokens };
}

/**
 * A hosted world's referee picks one offer through the world's gateway, each call usage-admitted
 * first. A refused admission is `referee-budget`; one that cannot be asked, or a failed call, is
 * `referee-unavailable`, as is a menu too large to ask about. Without the gateway's key, models
 * are off: no port (`referee-off`).
 */
export function hostedReferee(options: HostedRefereeOptions): RefereePort | undefined {
  const { key, name, credentials } = options.gateway;
  if (key === undefined) return undefined;
  const alias = decisionAliasThroughGateway(privateRefereeAlias(), name);
  const gateway = createModelGateway({
    aliases: [],
    adapters: {},
    decisionAliases: [alias],
    decisionAdapters: {
      [alias.route.provider]: options.adapter ?? new AiSdkDecisionAdapter(credentials),
    },
    // The world's spend limit is its usage budgets, asked before each call; the alias bounds a call.
    budget: { reserve: (scope, microusd) => ({ scope, microusd }), settle: () => undefined },
    accounting: options.accounting,
  });
  return async (menu: RefereeMenu): Promise<RefereeRuling> => {
    // A menu too large to ask about even by ids and names is refused before anything is admitted.
    const decision = visitorRefereeDecision(menu);
    if (!decision) return { refused: "referee-unavailable" };
    const callId = crypto.randomUUID();
    const admission = await options.admit(callId).catch(() => undefined);
    // A refusal may follow the database's hold, so it is released with no usage.
    if (admission === undefined || !admission.admitted) options.settle(callId, NO_CALL);
    if (admission === undefined) return { refused: "referee-unavailable" };
    if (!admission.admitted) return { refused: "referee-budget" };
    const result = await gateway
      .decide({
        alias: alias.alias,
        callId,
        // No guest id or token reaches the model.
        attribution: {
          tenantId: options.scope.tenantId,
          worldId: options.scope.worldId,
          actorId: null,
          audience: { kind: "world", id: options.scope.worldId },
        },
        state: decision.state,
        question: decision.question,
      })
      .catch(() => undefined);
    options.settle(
      callId,
      result
        ? decisionUsage(result.record)
        : { calls: null, inputTokens: null, outputTokens: null },
    );
    if (result?.status !== "completed") return { refused: "referee-unavailable" };
    // The proposal is one of the menu's own offers; the game checks it against the menu again.
    const ruling = decision.proposal(result.value.label) as RefereeRuling | undefined;
    return ruling ?? { refused: "referee-unavailable" };
  };
}
