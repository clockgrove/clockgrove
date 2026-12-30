import { randomUUID } from "node:crypto";
import {
  AiSdkDecisionAdapter,
  createModelGateway,
  decisionAlias,
  hintSpoilerDecision,
  InMemoryModelBudget,
  PPLX_DECIDER_MODEL,
  PPLX_DECIDER_PRICE_CEILING,
  privateRefereeAlias,
  visitorRefereeDecision,
} from "@clockgrove/model-gateway";
import type { HintScreen, RefereeMenu, RefereeRuling } from "@clockgrove/simulator";
import { type localSpend, SPEND_FOR } from "./spend.js";

/** A shared world's list has acts a private game has not, so a recorded act is matched as written. */
type ScriptedRuling = {
  /** Fetched before a shared world is given this ruling, so a test can act meanwhile. */
  readonly during?: string;
} & (
  | RefereeRuling
  | { readonly refused: "referee-unavailable"; readonly afterDispatch: true }
  | {
      readonly kind: "act";
      readonly act: Readonly<Record<string, unknown>>;
      /** What the act takes from the words, as each question's label; the first is `first`. */
      readonly answers?: Readonly<Record<string, string>>;
    }
);
export type RefereeScript = Readonly<Record<string, ScriptedRuling | readonly ScriptedRuling[]>>;

/**
 * Play only recorded decisions. The simulator still checks each choice against the current menu.
 * A list answers successive requests for its text in order and then repeats its last entry.
 */
export function scriptedReferee(script: RefereeScript) {
  const rulings = new Map(Object.entries(script));
  const asked = new Map<string, number>();
  return async ({ action }: RefereeMenu): Promise<RefereeRuling> => {
    const entry = rulings.get(action);
    if (!Array.isArray(entry))
      return (entry as RefereeRuling | undefined) ?? { refused: "referee-unavailable" };
    const index = asked.get(action) ?? 0;
    asked.set(action, index + 1);
    return (
      (entry[Math.min(index, entry.length - 1)] as RefereeRuling | undefined) ?? {
        refused: "referee-unavailable",
      }
    );
  };
}

export function refereeDecisions(
  scope: { tenantId: string; worldId: string },
  spend: ReturnType<typeof localSpend>,
  capMicrousd: number,
  log?: (message: string) => void,
): (menu: RefereeMenu) => Promise<RefereeRuling> {
  const alias = privateRefereeAlias();
  // The referee's reservations and settlements are marked so the host tells its spend apart.
  const refereeSpend = (request: Request) => {
    if (new URL(request.url).origin !== "https://spend") return spend(request);
    const marked = new Request(request);
    marked.headers.set(SPEND_FOR, "referee");
    return spend(marked);
  };
  const gateway = createModelGateway({
    aliases: [],
    adapters: {},
    decisionAliases: [alias],
    decisionSpend: { fetch: refereeSpend },
    // Only the reserving host replaces this placeholder with the session credential.
    decisionAdapters: { "vercel-ai-gateway": new AiSdkDecisionAdapter(() => randomUUID()) },
    budget: new InMemoryModelBudget(() => capMicrousd),
    accounting: {
      record() {
        throw new Error("Unexpected non-decision call");
      },
      recordDecision({ callId, outcome, costMicrousd }) {
        log?.(JSON.stringify({ event: "referee-decision", callId, outcome, costMicrousd }));
      },
    },
  });
  return gatewayReferee(gateway, alias.alias, scope);
}

/**
 * Asks `gateway` for one label of the menu's closed choice and maps it back to the offer it names;
 * a label the menu never offered, a menu too large to ask about, or a failed call, is `referee-unavailable`.
 */
export function gatewayReferee(
  gateway: Pick<ReturnType<typeof createModelGateway>, "decide">,
  alias: string,
  scope: { tenantId: string; worldId: string },
): (menu: RefereeMenu) => Promise<RefereeRuling> {
  return async (menu) => {
    const decision = visitorRefereeDecision(menu);
    // A menu too large to ask about even by ids and names is refused without a model call.
    if (!decision) return { refused: "referee-unavailable" };
    const result = await gateway.decide({
      alias,
      callId: randomUUID(),
      // No guest id or token reaches the model.
      attribution: {
        tenantId: scope.tenantId,
        worldId: scope.worldId,
        actorId: null,
        audience: { kind: "world", id: scope.worldId },
      },
      state: decision.state,
      question: decision.question,
    });
    // A label maps back to the very offer the menu holds, so its act is the game's own action.
    if (result.status === "completed")
      return (
        (decision.proposal(result.value.label) as RefereeRuling | undefined) ?? {
          refused: "referee-unavailable",
        }
      );
    return result.code === "spend-cap-reached" || result.code === "budget_exceeded"
      ? { refused: "referee-budget" }
      : { refused: "referee-unavailable" };
  };
}

/** Whether an authored hint reveals something unseen; `undefined` (spent or failed) leaves it to the name screen. */
export function hintDecisions(
  scope: { tenantId: string; worldId: string },
  spend: ReturnType<typeof localSpend>,
  capMicrousd: number,
  log?: (message: string) => void,
): (screen: HintScreen) => Promise<boolean | undefined> {
  const alias = decisionAlias({
    alias: "private.hint",
    model: PPLX_DECIDER_MODEL,
    priceUsdPerMTok: PPLX_DECIDER_PRICE_CEILING,
  });
  const gateway = createModelGateway({
    aliases: [],
    adapters: {},
    decisionAliases: [alias],
    decisionSpend: { fetch: spend },
    // Only the reserving host replaces this placeholder with the session credential.
    decisionAdapters: { "vercel-ai-gateway": new AiSdkDecisionAdapter(() => randomUUID()) },
    budget: new InMemoryModelBudget(() => capMicrousd),
    accounting: {
      record() {
        throw new Error("Unexpected non-decision call");
      },
      recordDecision({ callId, outcome, costMicrousd }) {
        log?.(JSON.stringify({ event: "hint-decision", callId, outcome, costMicrousd }));
      },
    },
  });
  return async (screen) => {
    const decision = hintSpoilerDecision(screen);
    const result = await gateway.decide({
      alias: alias.alias,
      callId: randomUUID(),
      attribution: {
        tenantId: scope.tenantId,
        worldId: scope.worldId,
        actorId: null,
        audience: { kind: "world", id: scope.worldId },
      },
      state: decision.state,
      question: decision.question,
    });
    return result.status === "completed" ? decision.reveals(result.value.label) : undefined;
  };
}
