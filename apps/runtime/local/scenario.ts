// A local world's scenario (issue 674): pack data in `<pack>/local-scenarios/<name>.json` that brings
// the world started by `pnpm dev:world --scenario <name>` into a named state. It is a short list of
// ordinary protocol requests made as the owner or the player, each checked against its expected
// status, so a scenario reaches only what any client could; it never touches the database.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** A scenario name: also its file's basename. */
export const SCENARIO_NAME = /^[a-z0-9][a-z0-9-]*$/u;
/** A scenario is a handful of requests, not a workload. */
const MAX_STEPS = 64;
/**
 * Decision: the most of a failed step's answer the error quotes. A refusal's JSON is a few hundred
 * characters, so this holds a whole one while keeping the one stderr line readable.
 */
const ANSWER_LIMIT = 2000;
/**
 * Decision: how long one step may take, answer included. On the scripted model route a step answers
 * in about a second, and a polled step waits a few (the six fixture scenario worlds start and run in
 * 10.7 s side by side); 30 s leaves room for a slow runner and still fails a hung step well inside
 * the 60 s per-file test limit.
 */
export const STEP_TIMEOUT_MS = 30_000;
/**
 * Decision: how often a `poll` step is sent again. A queued tool call completes in about a second on
 * the local world; a quarter second notices it promptly at four requests a second.
 */
const POLL_INTERVAL_MS = 250;

export interface ScenarioStep {
  readonly as: "owner" | "player";
  readonly post: string;
  readonly body: unknown;
  readonly save: Readonly<Record<string, string>>;
  /** Dot paths whose values must equal the specified strings before this step succeeds. */
  readonly expect?: Readonly<Record<string, string>>;
  readonly status: number;
  /**
   * How a Talk stream ends: `receipt` (its last frame is the receipt) or `waiting` (the turn waits
   * for an approval or a tool, so the stream closes with no receipt or refusal).
   */
  readonly ends: "receipt" | "waiting";
  /**
   * Resend until the status and expected fields match and saved paths have values, within the
   * step's deadline. This lets scenarios wait for asynchronous work such as a queued tool call.
   */
  readonly poll: boolean;
}

export interface Scenario {
  readonly name: string;
  readonly description: string;
  /**
   * `consumed` (the default): the world runs every queued external effect (an actor's tool call).
   * `held`: the world publishes them but consumes none, so each call stays queued.
   */
  readonly externalEffects: "consumed" | "held";
  readonly steps: readonly ScenarioStep[];
}

export interface ScenarioWorld {
  readonly origin: string;
  readonly scope: {
    readonly tenantId: string;
    readonly worldId: string;
    readonly timelineId: string;
    readonly spaceId: string;
  };
  readonly credentials: { readonly owner: string; readonly player: string };
  /** Sent with every step, besides its own headers. */
  readonly headers?: Readonly<Record<string, string>>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], where: string) {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) throw new Error(`${where} has unknown keys: ${unknown.join(", ")}`);
}

/** Reads and validates `<pack>/local-scenarios/<name>.json`. */
export async function readScenario(pack: string, name: string): Promise<Scenario> {
  if (!SCENARIO_NAME.test(name)) throw new Error(`scenario name "${name}" is not valid`);
  const file = path.join(pack, "local-scenarios", `${name}.json`);
  const where = `scenario "${name}"`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    throw new Error(`${where} cannot be read from ${file}: ${(error as Error).message}`);
  }
  if (!isRecord(parsed)) throw new Error(`${where} is not a JSON object`);
  onlyKeys(parsed, ["scenarioVersion", "description", "externalEffects", "steps"], where);
  if (parsed.scenarioVersion !== 1) throw new Error(`${where} must have scenarioVersion 1`);
  if (typeof parsed.description !== "string" || parsed.description.length === 0)
    throw new Error(`${where} must have a description`);
  const externalEffects = parsed.externalEffects ?? "consumed";
  if (externalEffects !== "consumed" && externalEffects !== "held")
    throw new Error(`${where}: "externalEffects" must be "consumed" or "held"`);
  const steps = parsed.steps;
  if (!Array.isArray(steps) || steps.length === 0)
    throw new Error(`${where} must have a non-empty steps array`);
  if (steps.length > MAX_STEPS)
    throw new Error(`${where} has ${steps.length} steps; at most ${MAX_STEPS} are allowed`);
  return {
    name,
    description: parsed.description,
    externalEffects,
    steps: steps.map((step: unknown, index) => {
      const at = `${where} step ${index + 1}`;
      if (!isRecord(step)) throw new Error(`${at} is not a JSON object`);
      onlyKeys(step, ["as", "post", "body", "save", "expect", "status", "ends", "poll"], at);
      if (step.as !== "owner" && step.as !== "player")
        throw new Error(`${at}: "as" must be "owner" or "player"`);
      if (typeof step.post !== "string" || !step.post.startsWith("/v1/runtime/"))
        throw new Error(`${at}: "post" must be a path starting with /v1/runtime/`);
      if (!isRecord(step.body)) throw new Error(`${at}: "body" must be a JSON object`);
      const save = step.save ?? {};
      if (!isRecord(save) || Object.values(save).some((value) => typeof value !== "string"))
        throw new Error(`${at}: "save" must map variable names to dot paths`);
      const expect = step.expect === undefined ? {} : step.expect;
      if (!isRecord(expect) || Object.values(expect).some((value) => typeof value !== "string"))
        throw new Error(`${at}: "expect" must map dot paths to expected strings`);
      const status = step.status ?? 200;
      if (typeof status !== "number" || !Number.isInteger(status))
        throw new Error(`${at}: "status" must be an HTTP status`);
      const ends = step.ends ?? "receipt";
      if (ends !== "receipt" && ends !== "waiting")
        throw new Error(`${at}: "ends" must be "receipt" or "waiting"`);
      const poll = step.poll ?? false;
      if (typeof poll !== "boolean") throw new Error(`${at}: "poll" must be true or false`);
      return {
        as: step.as,
        post: step.post,
        body: step.body,
        save,
        expect,
        status,
        ends,
        poll,
      } as ScenarioStep;
    }),
  };
}

/** Replaces `${name}` in every string of `value`; a string that is exactly one takes its value. */
function substitute(value: unknown, variables: ReadonlyMap<string, unknown>): unknown {
  if (typeof value === "string") {
    const lookup = (name: string) => {
      if (!variables.has(name)) throw new Error(`unknown variable \${${name}}`);
      return variables.get(name);
    };
    const whole = /^\$\{([^}]+)\}$/u.exec(value);
    if (whole !== null) return lookup(whole[1] as string);
    return value.replace(/\$\{([^}]+)\}/gu, (_, name: string) => {
      const found = lookup(name);
      return typeof found === "string" ? found : JSON.stringify(found);
    });
  }
  if (Array.isArray(value)) return value.map((item) => substitute(item, variables));
  if (isRecord(value))
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, substitute(item, variables)]),
    );
  return value;
}

function at(value: unknown, dotPath: string): unknown {
  let current = value;
  for (const key of dotPath.split(".")) {
    if (Array.isArray(current) && /^\d+$/u.test(key)) current = current[Number(key)];
    else if (isRecord(current)) current = current[key];
    else return undefined;
  }
  return current;
}

/**
 * Runs every step of `scenario` against the world in order; the first failure throws. Each step has
 * `STEP_TIMEOUT_MS`; once `stop` aborts, the runner returns at once without running another step.
 */
export async function runScenario(
  scenario: Scenario,
  world: ScenarioWorld,
  stop: AbortSignal,
  stepTimeoutMs: number = STEP_TIMEOUT_MS,
): Promise<void> {
  const variables = new Map<string, unknown>([
    ...Object.entries(world.scope),
    ["scope", world.scope],
  ]);
  for (const [index, step] of scenario.steps.entries()) {
    if (stop.aborted) return;
    const deadline = Date.now() + stepTimeoutMs;
    for (;;) {
      const saved = await sendStep(scenario, index, step, world, variables, stop, {
        deadline,
        stepTimeoutMs,
      });
      if (saved === "stopped") return;
      if (saved instanceof Map) {
        for (const [name, value] of saved) variables.set(name, value);
        break;
      }
      // A poll step that has not answered as expected yet is sent again until its deadline.
      if (!step.poll || Date.now() + POLL_INTERVAL_MS >= deadline) throw saved;
      await sleep(POLL_INTERVAL_MS, undefined, { signal: stop }).catch(() => undefined);
    }
  }
}

/** Sends one step once: the values it saves, the error that failed it, or `stopped`. */
async function sendStep(
  scenario: Scenario,
  index: number,
  step: ScenarioStep,
  world: ScenarioWorld,
  variables: ReadonlyMap<string, unknown>,
  stop: AbortSignal,
  { deadline, stepTimeoutMs }: { readonly deadline: number; readonly stepTimeoutMs: number },
): Promise<Map<string, unknown> | Error | "stopped"> {
  const remaining = Math.max(deadline - Date.now(), 0);
  const saved = new Map<string, unknown>();
  try {
    let status: number | undefined;
    let text = "";
    const fail = (reason: string): never => {
      throw new Error(
        `scenario "${scenario.name}" step ${index + 1} (POST ${step.post}) failed: ${reason}; status ${
          status ?? "none"
        }; answer: ${text.slice(0, ANSWER_LIMIT)}`,
      );
    };
    let stream = false;
    try {
      const body = JSON.stringify(substitute(step.body, variables));
      const response = await fetch(new URL(step.post, world.origin), {
        method: "POST",
        headers: {
          ...world.headers,
          authorization: `Bearer ${world.credentials[step.as]}`,
          "content-type": "application/json",
          accept: "application/x-ndjson, application/json",
        },
        body,
        signal: AbortSignal.any([stop, AbortSignal.timeout(remaining)]),
      });
      status = response.status;
      stream = (response.headers.get("content-type") ?? "").includes("application/x-ndjson");
      text = await response.text();
    } catch (error) {
      if (stop.aborted) return "stopped";
      if ((error as Error).name === "TimeoutError") fail(`no answer within ${stepTimeoutMs} ms`);
      fail((error as Error).message);
    }
    if (status !== step.status) fail(`expected status ${step.status}`);
    if (step.ends === "waiting" && !stream) fail("expected a Talk stream that ends waiting");
    // Talk answers a stream of frames; its last frame is the answer (the receipt, unless it waits).
    const json = stream
      ? (text
          .split("\n")
          .filter((line) => line.trim().length > 0)
          .at(-1) ?? "")
      : text;
    let answer: unknown;
    if (!(step.ends === "waiting" && json === "")) {
      try {
        answer = JSON.parse(json);
      } catch (error) {
        fail(`the answer is not JSON: ${(error as Error).message}`);
      }
    }
    if (stream) {
      const type = isRecord(answer) ? answer.type : undefined;
      if (step.ends === "receipt" && type !== "receipt")
        fail("the stream did not end with a receipt");
      if (step.ends === "waiting" && (type === "receipt" || type === "refused"))
        fail(`the stream ended with a ${type as string}, not waiting`);
    }
    for (const [dotPath, expected] of Object.entries(step.expect ?? {})) {
      if (at(answer, dotPath) !== expected) fail(`expected "${dotPath}" to equal "${expected}"`);
    }
    for (const [name, dotPath] of Object.entries(step.save)) {
      const value = at(answer, dotPath);
      if (value === undefined || value === null)
        fail(`the answer has nothing at "${dotPath}" to save as ${name}`);
      saved.set(name, value);
    }
    return saved;
  } catch (error) {
    return error as Error;
  }
}
