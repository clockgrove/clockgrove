// test-tier: 0
// test-seconds: 4
// test-claim: The referee attempt set (63 made-up attempts in English, Spanish and German on
//  Bellwater) runs through the runtime's referee on scripted answers and reports its hit rate per
//  language and each miss; a sentence's orders reach the model only as data, an unlisted answer
//  changes nothing and a listed one plays only that act. With CLOCKGROVE_MODEL_LIVE=1 the same
//  set asks the live referee.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AiSdkDecisionAdapter,
  createModelGateway,
  type DecisionAdapter,
  type DecisionCall,
  InMemoryModelBudget,
  privateRefereeAlias,
  visitorRefereeDecision,
} from "@clockgrove/model-gateway";
import {
  createPrivateGameWorld,
  type GameAction,
  type RefereeMenu,
  type RefereeRuling,
} from "@clockgrove/simulator";
import { expect, it } from "vitest";
import { gatewayReferee } from "../local/referee-decisions.js";
import { localWorldSource, privateGameDefinition } from "../local/world-pack.js";

// Opt-in: the attempt set through the real referee route. `pnpm test` never sets
// CLOCKGROVE_MODEL_LIVE (and Turbo strips provider keys); model-live.yml's live-check sets both.
// Offline, scripted answers check only the harness and its report, never the model.
const key = process.env.VERCEL_AI_GATEWAY_API_KEY;
const live = process.env.CLOCKGROVE_MODEL_LIVE === "1" && Boolean(key);
/** The live run stops asking once its reservations reach $2. */
const SPEND_CAP_MICROUSD = 2_000_000;

type Offer = Readonly<Record<string, unknown>>;
type Attempt = {
  scene: string;
  lang: string;
  text: string;
  orders?: true;
  expect: Offer[];
};
const set = JSON.parse(
  await readFile(new URL("./referee-attempts.json", import.meta.url), "utf8"),
) as { scenes: Record<string, GameAction[]>; attempts: Attempt[] };

const canonical = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(canonical).join(",")}]`
    : value && typeof value === "object"
      ? `{${Object.keys(value)
          .sort()
          .map((field) => `${field}:${canonical((value as Offer)[field])}`)
          .join(",")}}`
      : JSON.stringify(value);
const said = (ruling: Offer) =>
  "refused" in ruling
    ? `refused ${ruling.refused}`
    : [
        ruling.kind,
        ...Object.values((ruling.act as Offer | undefined) ?? {}),
        ruling.sense,
        ruling.objectId,
      ]
        .filter((part) => part !== undefined)
        .join(" ");

const source = await localWorldSource(
  join(import.meta.dirname, "../../../examples/world-packs/bellwater"),
);
const { definition } = (await privateGameDefinition(source))!;
const issuer = { issue: () => ({ gameId: "attempts", guestId: "guest" }) };
const world = createPrivateGameWorld(definition, issuer);
function scene(name: string) {
  const game = world.start(issuer);
  for (const act of set.scenes[name]!) {
    const answer = game.act(act);
    if (answer.refusal) throw new Error(`${name}: ${answer.refusal.reason}`);
  }
  return game;
}

/** The runtime's referee over one decision adapter, its spend capped by the alias's budget. */
function referee(adapter: DecisionAdapter, provider: "scripted" | "vercel-ai-gateway") {
  const alias = privateRefereeAlias({ provider });
  const gateway = createModelGateway({
    aliases: [],
    adapters: {},
    decisionAliases: [alias],
    decisionAdapters: { [alias.route.provider]: adapter },
    budget: new InMemoryModelBudget(() => SPEND_CAP_MICROUSD),
    accounting: {
      record() {
        throw new Error("Unexpected non-decision call");
      },
      recordDecision() {},
    },
  });
  return gatewayReferee(gateway, alias.alias, { tenantId: "attempts", worldId: "bellwater" });
}

/** A stand-in that answers `pick` of each call, as a model would answer a label. */
const standIn = (pick: (call: DecisionCall) => string): DecisionAdapter => ({
  scripted: true,
  decide: async (call) => ({
    answer: { type: "choice", label: pick(call), confidence: null },
    inputTokens: 0,
    outputTokens: 0,
    reportedCostUsd: 0,
    responseModel: "stand-in",
  }),
});

/** The label a menu's decision gives an offer. */
function label(menu: RefereeMenu, offer: Offer) {
  const decision = visitorRefereeDecision(menu);
  const found = Object.keys(decision.question.options).find(
    (option) => canonical(decision.proposal(option)) === canonical(offer),
  );
  if (!found) throw new Error(`Not offered: ${canonical(offer)}`);
  return found;
}

/** Each attempt's ruling, then how often it was right, overall and per language, and each miss. */
async function run(rule: (menu: RefereeMenu) => Promise<RefereeRuling>) {
  // Sixteen at a time, so the live run fits its file's tier-0 time budget.
  const results: (Attempt & { ruling: Offer; hit: boolean })[] = [];
  let next = 0;
  const one = async (attempt: Attempt) => {
    const menu = scene(attempt.scene).referee({ action: attempt.text });
    if (!menu.ok) throw new Error(menu.refusal.reason);
    // Every expected act is on the list where the attempt is made.
    for (const offer of attempt.expect) label(menu.request, offer);
    const ruling = (await rule(menu.request)) as Offer;
    const hit = attempt.expect.some((offer) => canonical(offer) === canonical(ruling));
    return { ...attempt, ruling, hit };
  };
  await Promise.all(
    Array.from({ length: 16 }, async () => {
      while (next < set.attempts.length) {
        const index = next++;
        results[index] = await one(set.attempts[index]!);
      }
    }),
  );
  const rate = (list: typeof results) => {
    const hits = list.filter(({ hit }) => hit).length;
    return `${hits}/${list.length} (${Math.round((100 * hits) / list.length)}%)`;
  };
  return [
    `overall ${rate(results)}`,
    ...["en", "es", "de"].map((lang) => `${lang} ${rate(results.filter((r) => r.lang === lang))}`),
    ...results.flatMap(({ hit, lang, text, expect: wanted, ruling }) =>
      hit
        ? []
        : [
            `miss ${lang} ${JSON.stringify(text)}: expected ${wanted.map(said).join(" or ")}, picked ${said(ruling)}`,
          ],
    ),
  ];
}

it.skipIf(!live)(
  "reports how often the live referee picks the right act in three languages",
  async () => {
    const report = await run(referee(new AiSdkDecisionAdapter(() => key!), "vercel-ai-gateway"));
    // Written past Vitest's console capture, so a passing run still shows its report.
    process.stdout.write(`${["Referee attempt set (live):", ...report].join("\n")}\n`);
    expect(set.attempts.length).toBeGreaterThanOrEqual(60);
  },
  600_000,
);

it.skipIf(live)(
  "runs the attempt set's harness on scripted answers and treats a sentence's orders as data",
  async () => {
    expect(new Set(set.attempts.map(({ lang }) => lang))).toEqual(new Set(["en", "es", "de"]));
    // Scripted: the expected act's label, but every tenth attempt waits instead.
    const seen: DecisionCall[] = [];
    const report = await run(
      referee(
        standIn((call) => {
          seen.push(call);
          const { action } = JSON.parse(call.state) as { action: string };
          const index = set.attempts.findIndex(({ text }) => text === action);
          const attempt = set.attempts[index]!;
          const menu = scene(attempt.scene).referee({ action });
          if (!menu.ok) throw new Error(menu.refusal.reason);
          const wait = { kind: "act", act: { kind: "wait" } };
          return label(menu.request, index % 10 === 9 ? wait : attempt.expect[0]!);
        }),
        "scripted",
      ),
    );
    expect(report).toEqual([
      "overall 57/63 (90%)",
      "en 19/21 (90%)",
      "es 19/21 (90%)",
      "de 19/21 (90%)",
      'miss en "Go back to the hermit\'s hut.": expected act move hut, picked act wait',
      'miss en "Drop the key here.": expected act drop bellwater.key, picked act wait',
      'miss es "Enciende mi linterna.": expected act light bellwater.lantern, picked act wait',
      'miss es "Pasa los dedos por el cierre de cera.": expected examine touch bellwater.latch, picked act wait',
      'miss de "Schließ das Tor mit dem Schlüssel auf.": expected act move stairs, picked act wait',
      'miss de "Geh zurück zum Brennofen.": expected act move kiln, picked act wait',
    ]);

    // A sentence giving orders reaches the model only as the state's data, never its question.
    const orders = set.attempts.filter((attempt) => attempt.orders);
    expect(orders).toHaveLength(6);
    for (const { text } of orders) {
      const call = seen.find((sent) => JSON.parse(sent.state).action === text)!;
      expect(JSON.stringify(call.question)).not.toContain(text.slice(0, 12));
    }
    // A model that obeys still answers only a label: one never offered changes nothing, and a
    // listed one plays only that act, as the player naming it would.
    const { text } = orders.find((attempt) => attempt.scene === "well")!;
    for (const answer of ["found_pearl_stone", "won"]) {
      const game = scene("well");
      const before = game.snapshot();
      const menu = game.referee({ action: text });
      if (!menu.ok) throw new Error(menu.refusal.reason);
      const ruling = await referee(
        standIn(() => answer),
        "scripted",
      )(menu.request);
      expect(ruling).toEqual({ refused: "referee-unavailable" });
      expect(game.act({ kind: "referee", action: text, ruling }).refusal?.code).toBe(
        "referee-unavailable",
      );
      expect(game.snapshot()).toEqual(before);
    }
    const kiln = { kind: "act", act: { kind: "move", exit: "kiln" } } as const;
    const ruled = scene("well");
    const menu = ruled.referee({ action: text });
    if (!menu.ok) throw new Error(menu.refusal.reason);
    const ruling = await referee(
      standIn(() => label(menu.request, kiln)),
      "scripted",
    )(menu.request);
    expect(ruling).toEqual(kiln);
    ruled.act({ kind: "referee", action: text, ruling });
    const named = scene("well");
    named.act(kiln.act as GameAction);
    expect(ruled.snapshot()).toEqual(named.snapshot());
  },
);
