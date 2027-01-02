// package-export: *

import type { CommandEnvelope } from "@clockgrove/contracts";
import type { NamedRandomState } from "@clockgrove/domain";
import { canonicalSerialize } from "../canonical.js";
import { createDeterministicIdSource } from "../deterministic-id.js";
import { type RowAccessReport, StagingFailed } from "../live-world/rows.js";
import type {
  LivePlace,
  LiveRows,
  PlaceSeeds,
  StagedPlace,
  StagedRows,
} from "../live-world/world-rows.js";
import {
  EventRegistry,
  ReducerRegistry,
  validType,
  validVersion,
  verifyReducers,
} from "../reducers/registry.js";
import type { KernelTransitionResult, ProjectionDelta, ScheduleMutation } from "../transition.js";
import { type Refusal, RefusalSignal, type RegistrationResult, refusal } from "./refusal.js";
import {
  CheckRegistry,
  type CommandRegistration,
  CommandRegistry,
  type DraftEvent,
  type EmittedEvent,
  type ExecutorInput,
  type InvariantContext,
  type KernelVersionSet,
  type PreconditionContext,
  type VerificationMode,
} from "./registry.js";

export interface KernelDefinition<
  TState,
  TInput extends ExecutorInput,
  TEvent extends DraftEvent,
  TExtra,
> {
  readonly commands: CommandRegistry<TState, TInput, TEvent, TExtra>;
  /**
   * Optional scheduled-input registrations, keyed by the scheduled `(type, schemaVersion)`. When
   * absent, scheduled stimuli stay `unsupported-input` at `input.kind`.
   */
  readonly scheduled?: CommandRegistry<TState, TInput, TEvent, TExtra>;
  readonly events: EventRegistry;
  readonly reducers: ReducerRegistry<TState, TEvent>;
  readonly preconditions: CheckRegistry<PreconditionContext<TState, TInput>>;
  readonly invariants: CheckRegistry<InvariantContext<TState, TEvent> & { readonly state: TState }>;
  /**
   * Validates the full input and returns the immutable decoded partition state; throws signals.
   * With a live state, the partition must be one `live.holds` and is not decoded again; the act
   * runs on `live.state`, which is the whole state or, when `live.place`, the place it reads.
   */
  readonly decodeInput: (
    input: TInput,
    live:
      | {
          readonly holds: (state: TState) => boolean;
          readonly state: TState;
          /** The place the act runs on; absent when it runs on the whole state. */
          readonly place?: LivePlace<TState>;
          readonly fingerprint?: string | undefined;
        }
      | undefined,
  ) => TState;
  /**
   * The place an act runs on, from the `seeds` its registration's scope names: what every act of
   * these registries reads besides. `undefined` runs the act on the whole state.
   */
  readonly scope?: (input: TInput, seeds: PlaceSeeds) => PlaceSeeds | undefined;
  readonly revisionOf: (state: TState) => bigint;
  readonly deriveDelta: (initial: TState, final: TState) => ProjectionDelta<TState>;
}

export interface ExecuteOptions<TState = unknown> {
  /** Explicit; never read from the environment. Delta verification runs outside production. */
  readonly mode: VerificationMode;
  /**
   * The state its owner keeps live. The act starts from it, writes its changed rows in one
   * transaction, and moves it on only when the act is kept; a refused act puts the rows back.
   */
  readonly live?: LiveRows<TState>;
  /**
   * With `live`: only asks what the act would do. Its result holds the events and the whole state
   * they make, put together when it is read; no row is written, and the checks of the state after the act are left to the act itself.
   */
  readonly trial?: true;
}

export interface KernelExecution<TState, TEvent extends DraftEvent, TExtra>
  extends KernelTransitionResult<EmittedEvent<TEvent>, ScheduleMutation, ProjectionDelta<TState>> {
  readonly state: TState;
  readonly extra: TExtra | undefined;
  /** The rows the act read and changed; present on an act over a live state. Decides nothing. */
  readonly access?: RowAccessReport;
}

export type KernelOutcome<TState, TEvent extends DraftEvent, TExtra> =
  | Readonly<{ ok: true; result: KernelExecution<TState, TEvent, TExtra> }>
  | Readonly<{ ok: false; error: Refusal; access?: RowAccessReport }>;

export interface Kernel<TState, TInput extends ExecutorInput, TEvent extends DraftEvent, TExtra> {
  readonly definition: KernelDefinition<TState, TInput, TEvent, TExtra>;
  /** Total: always returns, never throws. */
  readonly execute: (
    input: TInput,
    options: ExecuteOptions<TState>,
  ) => KernelOutcome<TState, TEvent, TExtra>;
  readonly identity: () => Readonly<{
    commands: readonly (readonly [string, number])[];
    scheduled: readonly (readonly [string, number])[];
    events: readonly (readonly [string, number])[];
    reducers: readonly (readonly [string, number])[];
    preconditions: readonly (readonly [string, number])[];
    invariants: readonly (readonly [string, number])[];
  }>;
}

export type KernelCreation<
  TState,
  TInput extends ExecutorInput,
  TEvent extends DraftEvent,
  TExtra,
> =
  | Readonly<{ ok: true; kernel: Kernel<TState, TInput, TEvent, TExtra> }>
  | Readonly<{ ok: false; error: Refusal }>;

const MODES: readonly unknown[] = ["development", "test", "production"];
const SCHEDULED_KEYS = Object.freeze([
  "schemaVersion",
  "scheduleId",
  "commandId",
  "type",
  "payload",
] as const);

/** Verifies reducer exhaustiveness once, then binds the pure executor to the registries. */
export function createKernel<
  TState,
  TInput extends ExecutorInput,
  TEvent extends DraftEvent,
  TExtra,
>(
  definition: KernelDefinition<TState, TInput, TEvent, TExtra>,
): KernelCreation<TState, TInput, TEvent, TExtra> {
  const verified: RegistrationResult = verifyReducers(definition.events, definition.reducers);
  if (!verified.ok) return Object.freeze({ ok: false, error: verified.error });
  const kernel: Kernel<TState, TInput, TEvent, TExtra> = Object.freeze({
    definition,
    execute: (input: TInput, options: ExecuteOptions<TState>) => run(definition, input, options),
    identity: () =>
      Object.freeze({
        commands: definition.commands.identity(),
        scheduled: definition.scheduled?.identity() ?? [],
        events: definition.events.identity(),
        reducers: definition.reducers.identity(),
        preconditions: definition.preconditions.identity(),
        invariants: definition.invariants.identity(),
      }),
  });
  return Object.freeze({ ok: true, kernel });
}

function fail<TState, TEvent extends DraftEvent, TExtra>(
  error: Refusal,
  access?: RowAccessReport,
): KernelOutcome<TState, TEvent, TExtra> {
  return Object.freeze(access === undefined ? { ok: false, error } : { ok: false, error, access });
}

function signal(code: Refusal["code"], path: string, check?: string): RefusalSignal {
  return new RefusalSignal(refusal(code, path, check));
}

function run<TState, TInput extends ExecutorInput, TEvent extends DraftEvent, TExtra>(
  definition: KernelDefinition<TState, TInput, TEvent, TExtra>,
  input: TInput,
  options: ExecuteOptions<TState>,
): KernelOutcome<TState, TEvent, TExtra> {
  try {
    return Object.freeze({ ok: true, result: execute(definition, input, options) });
  } catch (error) {
    // Only the stable envelope survives: messages, stacks and host details are discarded.
    // A refused act on a live state also reports the rows it read and wrote before rollback.
    return error instanceof RefusalSignal
      ? fail(error.refusal, error.access)
      : fail(refusal("invalid-input", "input"));
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function deriveVersions(input: ExecutorInput, type: string, version: number): KernelVersionSet {
  const pack = input.pack as unknown;
  const policies = input.policies as unknown;
  if (!isRecord(pack) || !validType(pack.packId) || !validType(pack.packVersion))
    throw signal("invalid-input", "pack");
  const artifact = pack.pack;
  if (!isRecord(artifact) || typeof artifact.contentHash !== "string")
    throw signal("invalid-input", "pack.pack.contentHash");
  if (!isRecord(policies) || !isRecord(policies.policyVersions))
    throw signal("invalid-input", "policies.policyVersions");
  const policyVersions: Record<string, string> = {};
  for (const [name, value] of Object.entries(policies.policyVersions)) {
    if (typeof value !== "string") throw signal("invalid-input", "policies.policyVersions");
    policyVersions[name] = value;
  }
  return Object.freeze({
    worldPack: Object.freeze({
      packId: pack.packId,
      packVersion: pack.packVersion,
      contentHash: artifact.contentHash,
    }),
    policies: Object.freeze(policyVersions),
    command: Object.freeze({ type, version }),
  });
}

/**
 * Plain data copied and frozen at every depth; what is frozen whole already is shared. Anything but
 * plain objects and arrays is left for the canonical encoding to accept or refuse.
 */
function frozenCopy<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  const prototype: unknown = Object.getPrototypeOf(value);
  const list = Array.isArray(value);
  if (!list && prototype !== Object.prototype && prototype !== null) return value;
  const copy = (list ? value.slice() : { ...value }) as Record<string, unknown>;
  if (prototype === null) Object.setPrototypeOf(copy, null);
  let shared = Object.isFrozen(value);
  for (const key of Object.keys(copy)) {
    const item = copy[key];
    const kept = frozenCopy(item);
    if (kept === item) continue;
    copy[key] = kept;
    shared = false;
  }
  return shared ? value : (Object.freeze(copy) as T);
}

function freezeRandomState(state: NamedRandomState): NamedRandomState {
  if (
    Object.isFrozen(state) &&
    Object.values(state).every(
      (stream) =>
        Object.isFrozen(stream) &&
        Object.isFrozen(stream.algorithm) &&
        Object.isFrozen(stream.state),
    )
  )
    return state;
  return Object.freeze(
    Object.fromEntries(
      Object.entries(state).map(([name, stream]) => [
        name,
        Object.freeze({
          ...stream,
          algorithm: Object.freeze({ ...stream.algorithm }),
          state: Object.freeze([...stream.state]),
        }),
      ]),
    ),
  );
}

function execute<TState, TInput extends ExecutorInput, TEvent extends DraftEvent, TExtra>(
  definition: KernelDefinition<TState, TInput, TEvent, TExtra>,
  input: TInput,
  options: ExecuteOptions<TState>,
): KernelExecution<TState, TEvent, TExtra> {
  const mode: unknown = isRecord(options) ? options.mode : undefined;
  if (!MODES.includes(mode)) throw signal("invalid-input", "options.mode");
  const live = isRecord(options) ? options.live : undefined;
  if (live !== undefined && (!isRecord(live) || typeof live.stage !== "function"))
    throw signal("invalid-input", "options.live");
  const stimulus = input.input as { readonly kind: unknown; readonly [key: string]: unknown };
  const scheduledRegistry = definition.scheduled;
  let command: CommandEnvelope<string, unknown>;
  let type: string;
  let payload: Record<string, unknown>;
  let version: number;
  let registration: CommandRegistration<TState, TInput, TEvent, TExtra>;
  if (stimulus.kind === "command") {
    command = stimulus.command as CommandEnvelope<string, unknown>;
    const commandType: unknown = command.type;
    if (typeof commandType !== "string") throw signal("invalid-input", "command.type");
    type = commandType;
    const commandPayload: unknown = command.payload;
    if (!isRecord(commandPayload)) throw signal("invalid-input", "command.payload");
    payload = commandPayload;
    const commandVersion: unknown = payload.schemaVersion;
    if (!validVersion(commandVersion))
      throw signal("invalid-input", "command.payload.schemaVersion");
    version = commandVersion;
    const found = definition.commands.lookup(type, version);
    if (found === undefined)
      throw signal(
        "unknown-command-version",
        definition.commands.hasType(type) ? "command.payload.schemaVersion" : "command.type",
      );
    registration = found;
  } else if (stimulus.kind === "scheduled" && scheduledRegistry !== undefined) {
    const scheduled = stimulus.scheduled;
    if (!isRecord(scheduled) || Array.isArray(scheduled))
      throw signal("invalid-input", "input.scheduled");
    const record = scheduled as Record<string, unknown>;
    const keys = Reflect.ownKeys(record);
    for (const key of SCHEDULED_KEYS)
      if (!keys.includes(key) || record[key] === undefined)
        throw signal("invalid-input", `input.scheduled.${key}`);
    const extra = keys.filter((key) => !(SCHEDULED_KEYS as readonly unknown[]).includes(key));
    if (extra.length > 0) throw signal("invalid-input", `input.scheduled.${String(extra[0])}`);
    if (typeof record.scheduleId !== "string" || record.scheduleId.length === 0)
      throw signal("invalid-input", "input.scheduled.scheduleId");
    if (typeof record.commandId !== "string" || record.commandId.length === 0)
      throw signal("invalid-input", "input.scheduled.commandId");
    if (typeof record.type !== "string" || !validType(record.type))
      throw signal("invalid-input", "input.scheduled.type");
    if (!validVersion(record.schemaVersion))
      throw signal("invalid-input", "input.scheduled.schemaVersion");
    type = record.type;
    version = record.schemaVersion;
    const found = scheduledRegistry.lookup(type, version);
    if (found === undefined)
      throw signal(
        "unknown-command-version",
        scheduledRegistry.hasType(type) ? "input.scheduled.schemaVersion" : "input.scheduled.type",
      );
    registration = found;
    if (!isRecord(record.payload) || Array.isArray(record.payload))
      throw signal("invalid-input", "input.scheduled.payload");
    payload = record.payload as Record<string, unknown>;
    command = Object.freeze({
      commandId: record.commandId,
      type,
      payload,
    }) as unknown as CommandEnvelope<string, unknown>;
  } else throw signal("unsupported-input", "input.kind");

  // An act whose registration has a scope runs on its place: the live rows it reads, not the whole state.
  let place: LivePlace<TState> | undefined;
  if (live !== undefined && typeof live.place === "function" && registration.scope !== undefined) {
    let seeds: PlaceSeeds | undefined;
    try {
      seeds = registration.scope(payload, input);
      if (definition.scope !== undefined) seeds = definition.scope(input, seeds);
    } catch {
      seeds = undefined;
    }
    if (seeds !== undefined)
      try {
        place = live.place(seeds);
      } catch {
        throw signal("invalid-input", "options.live");
      }
  }
  // Set once the place's transaction is handed to its staged rows, which then close it.
  let handed = false;
  try {
    return act();
  } catch (error) {
    if (place !== undefined && !handed) {
      const access = place.release();
      if (error instanceof RefusalSignal && error.access === undefined) error.access = access;
    }
    throw error;
  }

  function act(): KernelExecution<TState, TEvent, TExtra> {
    // Whether the input names the live state is asked of the live rows, so an act on a place
    // never puts the whole state together.
    const state = definition.decodeInput(
      input,
      live === undefined
        ? undefined
        : {
            holds: (candidate: TState) =>
              typeof live.holds === "function" ? live.holds(candidate) : candidate === live.state,
            state: place?.state ?? live.state,
            ...(place === undefined || place.whole === true ? {} : { place }),
            // Read only by an act that goes on from a stopped one: it hashes every row since the last.
            get fingerprint() {
              return live.fingerprint;
            },
          },
    );
    const versions = deriveVersions(input, type, version);
    const partitionRevision = definition.revisionOf(state);

    // Expected-revision policy, checked before any handler code runs.
    const policy = registration.expectedRevision;
    const continuation = input.continuation;
    let expected: unknown;
    if (policy !== "none" && stimulus.kind === "command") {
      const fromContinuation = policy === "continuation-or-optional" && continuation !== undefined;
      expected = fromContinuation
        ? continuation.expectedRevision
        : (command.expected as { partitionRevision?: unknown } | undefined)?.partitionRevision;
      if (expected === undefined) {
        if (policy === "required")
          throw signal("invalid-input", "command.expected.partitionRevision");
      } else if (typeof expected !== "bigint") {
        throw signal(
          "invalid-input",
          fromContinuation ? "continuation.expectedRevision" : "command.expected.partitionRevision",
        );
      } else if (expected !== partitionRevision) {
        throw signal(
          "revision-conflict",
          fromContinuation ? "continuation.expectedRevision" : "command.expected.partitionRevision",
        );
      }
    }

    try {
      registration.validatePayload(payload, { state, input });
    } catch (error) {
      if (error instanceof RefusalSignal) throw error;
      throw signal("invalid-input", "payload");
    }

    const context: PreconditionContext<TState, TInput> = Object.freeze({
      input,
      command,
      payload,
      state,
      versions,
    });
    for (const precondition of definition.preconditions.ordered(type)) {
      const name = `${precondition.name}@${precondition.version}`;
      let offending: string | undefined;
      try {
        offending = precondition.check(context);
      } catch {
        throw signal("check-error", "precondition", name);
      }
      if (offending !== undefined) throw signal("precondition-failed", offending, name);
    }

    // A live state is the owner's frozen state, never decoded again, so it is not serialised.
    const snapshot = (): string =>
      canonicalSerialize([
        live === undefined ? input.partition.state : null,
        payload,
        input.randomState,
        input.ids.seed,
      ]);
    const before = snapshot();

    const events: EmittedEvent<TEvent>[] = [];
    let working = state;
    const emit = (event: TEvent): void => {
      const index = events.length;
      const fields = event as unknown as Record<string, unknown>;
      if (
        !isRecord(fields) ||
        !validType(fields.type) ||
        !validVersion(fields.schemaVersion) ||
        !definition.events.has(fields.type, fields.schemaVersion)
      )
        throw signal("unknown-event-version", `events[${index}].type`);
      const reducer = definition.reducers.lookup(fields.type, fields.schemaVersion);
      if (reducer === undefined) throw signal("unknown-event-version", `events[${index}].type`);
      const revision = definition.revisionOf(working);
      if (revision > BigInt(Number.MAX_SAFE_INTEGER))
        throw signal("handler-failed", `events[${index}].eventIndex`);
      // Provisional identity: the originating command identity plus the event index (the
      // partition revision before the event), through the stateless deterministic id source.
      const eventIndex = Number(revision);
      const ids = createDeterministicIdSource({ ...input.ids.seed, eventIndex });
      // Copied and frozen whole before it is reduced: what the handler does to its own objects
      // afterwards changes neither the event nor the state, so replay folds what was folded here.
      const draft = frozenCopy({
        ...event,
        payload: { ...(event.payload as object) },
        eventIndex,
        commandId: command.commandId,
        eventId: ids.next("EventId"),
      }) as unknown as EmittedEvent<TEvent>;
      try {
        working = reducer(working, draft);
      } catch {
        throw signal("reducer-failed", `events[${index}]`);
      }
      events.push(draft);
    };

    let output;
    try {
      output = registration.handler({
        input,
        command,
        payload,
        state,
        versions,
        workingState: () => working,
        eventCount: () => events.length,
        emit,
      });
    } catch (error) {
      if (error instanceof RefusalSignal) throw error;
      throw signal("handler-failed", "handler");
    }
    if (!isRecord(output)) throw signal("handler-failed", "handler");

    if (events.length === 0 && registration.idempotentNoOp !== true)
      throw signal("empty-result", "events");

    // The emitted events applied in emitted order, as replay applies them.
    const replay = (from: TState): TState =>
      events.reduce((reached, event, index) => {
        const reducer = definition.reducers.lookup(event.type, event.schemaVersion);
        if (reducer === undefined) throw signal("unknown-event-version", `events[${index}].type`);
        try {
          return reducer(reached, event);
        } catch {
          throw signal("reducer-failed", `events[${index}]`);
        }
      }, from);
    // Authoritative state: only the emitted events, which `working` is. Outside production they are
    // applied once more, so a handler that changed `workingState()` itself is found.
    const final = mode === "production" ? working : replay(state);

    if (snapshot() !== before) throw signal("mutation-detected", "input");

    if (live !== undefined && options.trial === true) {
      const derived = definition.deriveDelta(state, final);
      const fields = {
        events: Object.freeze(events),
        scheduleMutations: Object.freeze([...(output.scheduleMutations ?? [])]),
        projectionDelta: Object.freeze(derived),
        decisionDrafts: Object.freeze([...(output.decisionDrafts ?? [])]),
        evidenceDrafts: Object.freeze([...(output.evidenceDrafts ?? [])]),
        updatedRandomState: freezeRandomState(output.randomState ?? input.randomState),
        state: final,
        extra: output.extra,
      };
      if (place === undefined) return Object.freeze(fields);
      handed = true;
      place.release();
      if (place.whole === true) return Object.freeze(fields);
      // The place holds only what the act read. The whole state is the events on the whole the act
      // began from, put together only if someone reads it, even after the world has moved on.
      const began = live.version?.();
      const whole = began === undefined ? live.state : undefined;
      let reached: TState | undefined;
      const after = (): TState => {
        reached ??= replay(began === undefined ? (whole as TState) : began.state());
        return reached;
      };
      return lazily<KernelExecution<TState, TEvent, TExtra>>(fields, {
        state: after,
        ...(derived.delta === final
          ? { projectionDelta: () => Object.freeze({ ...derived, delta: after() }) }
          : {}),
      });
    }

    let staged: StagedRows | undefined;
    let whole: StagedPlace<TState>["state"] | undefined;
    if (live !== undefined) {
      try {
        if (place === undefined) staged = live.stage(final);
        else {
          handed = true;
          const onPlace = place.stage(final);
          staged = onPlace;
          whole = onPlace.state;
        }
      } catch (error) {
        // Staging that was rolled back still reports what the act read and wrote.
        const refused = signal("invalid-input", "options.live");
        if (error instanceof StagingFailed) refused.access = error.access;
        throw refused;
      }
    }
    let result: KernelExecution<TState, TEvent, TExtra>;
    try {
      const invariantContext = Object.freeze({ payload, initial: state, events, state: final });
      for (const invariant of definition.invariants.ordered(type)) {
        const name = `${invariant.name}@${invariant.version}`;
        let offending: string | undefined;
        try {
          offending = invariant.check(invariantContext);
        } catch {
          throw signal("check-error", "invariant", name);
        }
        if (offending !== undefined) throw signal("invariant-violated", offending, name);
      }

      const derived = definition.deriveDelta(state, final);
      if (mode !== "production") {
        let declared: string;
        try {
          declared = canonicalSerialize(output.projectionDelta);
        } catch {
          declared = "unencodable";
        }
        const reducerDerived = canonicalSerialize(derived);
        if (declared !== reducerDerived)
          throw signal(
            "delta-mismatch",
            `projectionDelta#declared=${declared};derived=${reducerDerived}`,
          );
      }

      // The whole result is built before the rows are kept, so nothing can refuse a kept act. An
      // act on a place leaves the whole state after it to be put together when someone reads it.
      const fields = {
        events: Object.freeze(events),
        scheduleMutations: Object.freeze([...(output.scheduleMutations ?? [])]),
        projectionDelta: Object.freeze(derived),
        decisionDrafts: Object.freeze([...(output.decisionDrafts ?? [])]),
        evidenceDrafts: Object.freeze([...(output.evidenceDrafts ?? [])]),
        updatedRandomState: freezeRandomState(output.randomState ?? input.randomState),
        state: final,
        extra: output.extra,
      };
      const after = whole;
      if (staged === undefined) result = Object.freeze(fields);
      else {
        const report = staged.report();
        result = lazily<KernelExecution<TState, TEvent, TExtra>>(
          { ...fields, access: report },
          {
            // Sorted and compared only if someone reads it.
            access: () => Object.freeze({ reads: report.reads, writes: report.writes }),
            ...(after === undefined ? {} : { state: after }),
            ...(after !== undefined && derived.delta === final
              ? { projectionDelta: () => Object.freeze({ ...derived, delta: after() }) }
              : {}),
          },
        );
      }
    } catch (error) {
      const refused = error instanceof RefusalSignal ? error : signal("invalid-input", "input");
      if (staged !== undefined) refused.access = staged.rollback();
      throw refused;
    }
    staged?.commit();
    return result;
  }
}

/**
 * `fields`, frozen, with each member named in `lazy` read through a getter that computes it once,
 * when first read, in the place its placeholder holds. A spread reads it, so pass the object
 * itself on; a canonical serialisation takes only data properties, so serialise a spread copy.
 * `aside` can be read by name but is in no spread, comparison or serialisation.
 */
export function lazily<T extends object>(
  fields: T,
  lazy: Readonly<Partial<Record<keyof T & string, () => unknown>>>,
  aside: Partial<T> = {},
): T {
  const target: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(aside))
    Object.defineProperty(target, name, { value, enumerable: false });
  for (const [name, value] of Object.entries(fields)) {
    const compute = (lazy as Readonly<Record<string, (() => unknown) | undefined>>)[name];
    if (compute === undefined) {
      target[name] = value;
      continue;
    }
    let done = false;
    let computed: unknown;
    Object.defineProperty(target, name, {
      enumerable: true,
      get: () => {
        if (!done) {
          computed = compute();
          done = true;
        }
        return computed;
      },
    });
  }
  return Object.freeze(target) as T;
}
