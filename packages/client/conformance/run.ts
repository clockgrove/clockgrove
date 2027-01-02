import type {
  ConformanceAction,
  ConformanceAdapter,
  ConformanceCommand,
  ConformanceEvent,
  ConformanceScope,
} from "./adapter.js";
import suite from "./scenarios.json" with { type: "json" };

/** One scenario step: an object with exactly one of these keys. */
export interface ConformanceStep {
  readonly connect?: Record<string, never>;
  readonly open?: Record<string, never>;
  /** The name of a frame in the suite's `frames` table. */
  readonly deliver?: string;
  readonly close?: Record<string, never>;
  readonly error?: Record<string, never>;
  readonly refuse?: Record<string, never>;
  readonly unanswered?: Record<string, never>;
  readonly signOut?: Record<string, never>;
  readonly advance?: number;
  readonly command?: ConformanceCommand;
  readonly respond?: { readonly status: number; readonly body: unknown };
  /** Every frame the client sent since the previous `expectSent`, parsed as JSON. */
  readonly expectSent?: readonly unknown[];
  /** The number of sockets the client has opened in this scenario. */
  readonly expectSockets?: number;
  readonly expectState?: {
    readonly status: string;
    readonly revision: string | null;
    readonly entities?: readonly string[];
  };
  /** The next request not yet expected; `"$uuid"` in its body matches any UUID string. */
  readonly expectRequest?: {
    readonly method: string;
    readonly path: string;
    readonly authorization?: string;
    readonly body: unknown;
  };
  /** The next command result not yet expected. */
  readonly expectResult?: Readonly<Record<string, unknown>>;
  /** The dedupe keys of every cue the client showed since the previous `expectCues`, in order. */
  readonly expectCues?: readonly string[];
}

export interface ConformanceScenario {
  readonly name: string;
  readonly claim: string;
  readonly scope: ConformanceScope;
  readonly steps: readonly ConformanceStep[];
}

export interface ConformanceSuite {
  readonly origin: string;
  readonly credential: string;
  readonly frames: Readonly<Record<string, string>>;
  readonly scenarios: readonly ConformanceScenario[];
}

export interface ScenarioOutcome {
  readonly name: string;
  readonly passed: boolean;
  /** The first mismatch, naming its step. */
  readonly failure?: string;
}

export const conformanceSuite: ConformanceSuite = suite as ConformanceSuite;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function matches(expected: unknown, actual: unknown): boolean {
  if (expected === "$uuid") return typeof actual === "string" && UUID.test(actual);
  if (Array.isArray(expected))
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((item, index) => matches(item, actual[index]))
    );
  if (typeof expected === "object" && expected !== null) {
    if (typeof actual !== "object" || actual === null || Array.isArray(actual)) return false;
    const keys = Object.keys(expected);
    return (
      keys.length === Object.keys(actual).length &&
      keys.every(
        (key) =>
          key in actual &&
          matches(
            (expected as Record<string, unknown>)[key],
            (actual as Record<string, unknown>)[key],
          ),
      )
    );
  }
  return expected === actual;
}

class Mismatch extends Error {}

function expect(what: string, expected: unknown, actual: unknown): void {
  if (!matches(expected, actual))
    throw new Mismatch(
      `${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
}

function parsed(frame: string): unknown {
  try {
    return JSON.parse(frame);
  } catch {
    return frame;
  }
}

async function runScenario(
  adapter: ConformanceAdapter,
  suite: ConformanceSuite,
  scenario: ConformanceScenario,
): Promise<ScenarioOutcome> {
  const events: ConformanceEvent[] = [];
  const consumed = { send: 0, request: 0, result: 0, cue: 0 };
  // The events of one type, and how many of them earlier expectations consumed.
  const next = <T extends "send" | "request" | "result" | "cue">(type: T) => ({
    of: events.filter(
      (event): event is Extract<ConformanceEvent, { type: T }> => event.type === type,
    ),
    from: consumed[type],
  });
  let session: Awaited<ReturnType<ConformanceAdapter["session"]>> | undefined;
  let at = "session";
  try {
    session = await adapter.session((event) => events.push(event));
    for (const [index, step] of scenario.steps.entries()) {
      const keys = Object.keys(step) as (keyof ConformanceStep)[];
      const key = keys[0];
      at = `step ${index + 1} (${key})`;
      if (keys.length !== 1 || key === undefined) throw new Mismatch("a step has exactly one key");
      let action: ConformanceAction | undefined;
      if (key === "connect")
        action = {
          type: "connect",
          scope: scenario.scope,
          credential: suite.credential,
          origin: suite.origin,
        };
      else if (
        key === "open" ||
        key === "close" ||
        key === "error" ||
        key === "refuse" ||
        key === "unanswered" ||
        key === "signOut"
      )
        action = { type: key };
      else if (key === "deliver") {
        const frame = suite.frames[step.deliver ?? ""];
        if (frame === undefined) throw new Mismatch(`no frame named ${step.deliver}`);
        action = { type: "deliver", frame };
      } else if (key === "advance") action = { type: "advance", ms: step.advance ?? 0 };
      else if (key === "command" && step.command)
        action = { type: "command", command: step.command };
      else if (key === "respond" && step.respond) action = { type: "respond", ...step.respond };
      if (action) {
        await session.act(action);
        continue;
      }
      if (key === "expectSent") {
        const { of, from } = next("send");
        consumed.send = of.length;
        expect(
          "sent frames",
          step.expectSent,
          of.slice(from).map(({ frame }) => parsed(frame)),
        );
      } else if (key === "expectCues") {
        const { of, from } = next("cue");
        consumed.cue = of.length;
        expect(
          "cues shown",
          step.expectCues,
          of.slice(from).map(({ dedupeKey }) => dedupeKey),
        );
      } else if (key === "expectSockets") {
        const sockets = events.filter((event) => event.type === "socket").length;
        expect("sockets opened", step.expectSockets, sockets);
      } else if (key === "expectState" && step.expectState) {
        const state = events.findLast((event) => event.type === "state");
        if (!state) throw new Mismatch("no state was reported");
        const { status, revision, entities } = step.expectState;
        expect(
          "state",
          entities ? { status, revision, entities } : { status, revision },
          entities
            ? { status: state.status, revision: state.revision, entities: state.entities }
            : { status: state.status, revision: state.revision },
        );
      } else if (key === "expectRequest" && step.expectRequest) {
        const { of, from } = next("request");
        const request = of[from];
        if (!request) throw new Mismatch("no request was made");
        consumed.request = from + 1;
        const { authorization, ...expected } = step.expectRequest;
        expect("request", authorization === undefined ? expected : { ...expected, authorization }, {
          method: request.method,
          path: request.path,
          body: request.body,
          ...(authorization === undefined ? {} : { authorization: request.authorization }),
        });
      } else if (key === "expectResult") {
        const { of, from } = next("result");
        const result = of[from];
        if (!result) throw new Mismatch("no command result was reported");
        consumed.result = from + 1;
        expect("result", step.expectResult, result.result);
      } else throw new Mismatch(`unknown step ${key}`);
    }
    return { name: scenario.name, passed: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { name: scenario.name, passed: false, failure: `${at}: ${message}` };
  } finally {
    await session?.end().catch(() => undefined);
  }
}

/** Runs each scenario on a fresh session of the adapter, in order. */
export async function runConformance(
  adapter: ConformanceAdapter,
  scenarios: readonly ConformanceScenario[] = conformanceSuite.scenarios,
  suite: ConformanceSuite = conformanceSuite,
): Promise<ScenarioOutcome[]> {
  const outcomes: ScenarioOutcome[] = [];
  for (const scenario of scenarios) outcomes.push(await runScenario(adapter, suite, scenario));
  return outcomes;
}
