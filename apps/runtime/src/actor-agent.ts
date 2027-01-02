import {
  CAPABILITY_REGISTRY,
  type CapabilityDefinition,
  type CapabilityEvidence,
  type CapabilityGrants,
  type ClaimedTurnCheckpoint,
  type ClaimedTurnInput,
  type ConversationParticipant,
  ConversationRefusedError,
  type ConversationResponder,
  type ConversationResponse,
  type ConversationStore,
  type CrisisReferralOutcome,
  type GuestModelContext,
  type OwnerTalkRequest,
  PAIRED_FIXTURE_INPUT,
  PAIRED_FIXTURE_MODEL,
  promptCommunicationStyle,
  SELF_CAPABILITIES,
  type ShadowDecider,
  type StoredCommandProposal,
  type TurnCommandRecord,
  type TurnFiber,
  type TurnInput,
  type TurnModelStepLimits,
  type TurnModelStepReservation,
  type TurnToolCall,
} from "@clockgrove/application";
import {
  asksHowKnown,
  authoredSources,
  type ConversationReferral,
  howKnownAnswer,
  isSpeech,
  scriptedMemoryAnswer,
  type TalkReceipt,
  type TalkStreamFrame,
} from "@clockgrove/contracts";
import type { ActorWorldCommand, PreparedModelStep, PreparedResponder } from "./actor-model.js";
import {
  CONVERSATION_REFUSAL_STATUS,
  type ConversationStores,
  scriptedConversationReply,
} from "./conversations.js";
import type { TurnCrisisReferral } from "./crisis-referral.js";
import { aloud, spokenTurn } from "./guest-talk.js";
import { REPLY_JUDGE } from "./reply-claims.js";
import {
  type AdmissionAnswer,
  admittedShadowDecider,
  type SpendAdmission,
} from "./usage-admission.js";

/**
 * The portable half of `ActorAgentDO`: logical session lanes,
 * the perception inbox, the capability revision and the recovery metadata of one actor's owner,
 * and the turn fiber that runs each Caretaker message through its checkpointed phases. Every fact
 * it holds is rebuilt from PostgreSQL or is presentation; the owner keeps no world truth.
 */

/** What a turn ends with: the committed receipt or a refusal. */
export type TurnOutcome =
  | { readonly receipt: TalkReceipt; readonly refused?: undefined }
  | { readonly refused: ConversationRefusedError["code"]; readonly receipt?: undefined };

/** An activation the owner admits; only direct messages have a producer today. */
export interface DirectMessageActivation {
  readonly kind: "direct_message";
  readonly sessionId: string;
  readonly messageId: string;
}

/** Recovery metadata in the owner's local storage: rebuildable, never canonical. */
export interface ActorAgentRecovery {
  readonly schemaVersion: 1;
  /** The incarnation that last initialized, and how many incarnations this owner has had. */
  readonly incarnation: string;
  readonly incarnations: number;
  /** The newest capability revision announced to this actor (the RW-0506 hook). */
  readonly capabilityRevision: number;
  /** Turns this incarnation found open in PostgreSQL and resumed. */
  readonly recoveredTurns: number;
}

/** Owner decisions for tool-using turns (issue 165, 2026-11-09); composition supplies model pricing. */
export interface TurnResearchPolicy {
  readonly maxCalls: number;
  readonly maxModelSteps: number;
  readonly maxCostMicrousd: number;
  readonly modelStepReserveMicrousd: number;
}

export interface TurnResearchHost {
  readonly policy: TurnResearchPolicy;
  /** Enqueues or reads the deterministic call; undefined means canonical Queue work is pending. */
  executeTool(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    proposal: StoredCommandProposal,
    call: TurnToolCall,
  ): Promise<TurnToolCall | undefined>;
  /** Trusted composition reads canonical human approval; model/tool output cannot decide it. */
  approvalState?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    proposal: StoredCommandProposal,
    call: TurnToolCall,
  ): Promise<
    | "preview_blocked"
    | "not_required"
    | "waiting"
    | "approved"
    | "denied"
    | "expired"
    | "revoked"
    | "approver_unconfigured"
  >;
  /**
   * Whether the call already has its effect intent: admission is asked once per call, before the
   * intent; a later pass of the same call only reads its recorded result.
   */
  toolIntended?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    call: TurnToolCall,
  ): Promise<boolean>;
  /** Presentation only: observes the canonical attempt without dispatching or invoking cognition. */
  waitForToolStart?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    call: TurnToolCall,
  ): Promise<boolean>;
}

function citedReply(text: string, calls: readonly TurnToolCall[]): string {
  const recorded = new Set(
    calls.filter((call) => call.status !== "waiting").map((call) => `[tool:${call.callId}]`),
  );
  const cited = new Set<string>();
  const clean = text
    .replace(/\[tool:[^\]\r\n]*\]/gu, (citation) => {
      if (!recorded.has(citation)) return "[unverified tool citation]";
      cited.add(citation);
      return citation;
    })
    .trim();
  // Evidence is what the reply relied on: the calls it cited, else the usable results only.
  const evidence = calls
    .filter((call) =>
      cited.size > 0
        ? cited.has(`[tool:${call.callId}]`)
        : call.status === "succeeded" || call.status === "simulated",
    )
    .map((call) => `[tool:${call.callId}]`);
  return evidence.length === 0 ? clean : `${clean}\n\nResearch evidence: ${evidence.join(" ")}`;
}

/** The owner-specific edges of a fiber: its lease holder, connection, checkpoint hook and keep-alive. */
export interface TurnFiberHost {
  /** Judges what a model phrased for a turn's reply (issue 1987); none without the gateway's key. */
  replyJudge?(participant: ConversationParticipant, fiber: TurnFiber): ShadowDecider | undefined;
  readonly holder: string;
  /** The actor this owner serves. */
  readonly actorId: string;
  readonly stores: ConversationStores;
  readonly respond: ConversationResponder;
  /**
   * The same model step, built and measured before it is sent: a research turn reserves the step's
   * measured worst case instead of the policy's fixed reserve (issue 349).
   */
  readonly prepare?: PreparedResponder | undefined;
  reservePilotCall?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    ceilingMicrousd: number,
  ): Promise<boolean>;
  readonly research?: TurnResearchHost | undefined;
  capabilityRevision(): number;
  /**
   * Asks the space's budgets and admission hook before a model call or tool call of the turn
   * (`docs/protocols/usage.md`); absent, every call is admitted. A refusal's `cause` is a
   * `UsageRefusalCause`, with `usage_admission_refused:<reason>` for a hook's refusal.
   */
  admit?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    category: "model_call" | "tool_call",
    resource?: string,
    /** What asks; the turn's own step when absent. Each source holds a reservation of its own. */
    source?: "run_fallback" | "reply_judge",
  ): Promise<AdmissionAnswer>;
  priceGuestStep?(input: string, prompt: string): { withheld: boolean } | undefined;
  readyModelStep?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    limits: TurnModelStepLimits,
    promptEpoch: string,
    spending?: ClaimedTurnCheckpoint["spending"],
  ): Promise<Exclude<TurnModelStepReservation, "reserved"> | "outdated" | AdmissionAnswer>;
  authoredResponse?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    /** `referral` is what a referral turn says; the reply it gives is that or judged against it. */
    input: TurnInput & { readonly referral?: string },
  ): Promise<ConversationResponse | undefined>;
  deterministicResponse?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    input: TurnInput,
  ): Promise<{ readonly evaluationId: string; readonly text: string } | undefined>;
  shadowModel?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    input: TurnInput,
    autonomous: boolean,
  ): Promise<void>;
  beforeModel?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    input: TurnInput,
  ): Promise<boolean | undefined>;
  /**
   * The resident's authored line for a shared guest, whom every service outcome is answered with and
   * told no cause; undefined for any other participant. What it holds against them comes first,
   * except in a referral turn.
   */
  plainLine?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    referred?: boolean,
  ): Promise<string | undefined>;
  /** Whether the resident turns away the visitor speaking to it, whatever they ask. */
  turnsAway?(participant: ConversationParticipant, fiber: TurnFiber): Promise<boolean>;
  /**
   * What this owner may do for the turn's member: the registry's grants for the member's runtime
   * grants. Undefined when the owner holds no trusted context (a recovered turn), which abandons
   * the attempt so the client's retry carries one.
   */
  grants?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
  ): CapabilityGrants | undefined | Promise<CapabilityGrants | undefined>;
  /** Submits an authorized world command through the ordinary world-command path. */
  submitCommand?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    proposal: StoredCommandProposal,
    call: ActorWorldCommand,
  ): Promise<TurnCommandRecord>;
  /**
   * Executes an accepted self capability (issue 322): the actor's own subscriptions, intentions,
   * perception listing, self-inspection and document write. Answers the record's status, code,
   * summary and result; the fiber adds the grant and arguments.
   */
  executeSelf?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    proposal: StoredCommandProposal,
    definition: CapabilityDefinition,
    input: unknown,
  ): Promise<SelfOutcome>;
  /**
   * Called once a reply has committed, with its text, and never awaited: shadow judging of the
   * reply (issue 271) runs beside the turn and can neither delay nor change it.
   */
  afterReply?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    reply: string,
    prompt?: string,
  ): void;
  /**
   * The world's live crisis referral for a human turn's message (issue 268): its item, steering
   * and judges. Undefined when the configuration is unbound, the world has no referral policy or
   * the turn is an autonomous wake its durable activation names. Throws when it cannot tell: the
   * owner holds no trusted context (a recovered turn) or the world's policy cannot be read.
   */
  crisisReferral?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    message: string,
  ): Promise<TurnCrisisReferral | undefined>;
  /** The provider refused the turn's model call (issue 270); never fails the turn. */
  providerBlocked?(participant: ConversationParticipant, fiber: TurnFiber): Promise<void>;
  /**
   * Called after every durable checkpoint, and inside `model_running` after the first streamed
   * delta, with the phase just reached. The owner records it for recovery; a local fault binding
   * may end the incarnation there.
   */
  checkpointed(fiber: TurnFiber, phase: string): Promise<void>;
  /** Runs the fiber under the platform's keep-alive and interrupted-work recovery. */
  durable<T>(
    fiber: TurnFiber,
    participant: ConversationParticipant,
    run: () => Promise<T>,
  ): Promise<T>;
}

/** What a self capability did: the step's outcome and its bounded result. */
export interface SelfOutcome {
  readonly status: "committed" | "refused";
  readonly code: string | null;
  readonly summary: string;
  readonly result: unknown;
}

/** The arguments recorded for a call; document text is private cognition, so only its digest. */
async function recordedArguments(capability: string, input: unknown): Promise<unknown> {
  if (capability === "document.write" && typeof input === "object" && input !== null) {
    const { path, content } = input as { path?: unknown; content?: unknown };
    if (typeof content === "string") {
      const bytes = new TextEncoder().encode(content);
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      return {
        path: typeof path === "string" ? path : null,
        octets: bytes.length,
        sha256: [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join(""),
      };
    }
  }
  let requiresJsonEnvelope = false;
  const text = JSON.stringify(input ?? null, (key, value) => {
    if (
      key.includes("\u0000") ||
      !key.isWellFormed() ||
      (typeof value === "string" && (value.includes("\u0000") || !value.isWellFormed()))
    )
      requiresJsonEnvelope = true;
    return value;
  });
  // PostgreSQL JSONB cannot hold NUL or lone surrogates, even for a refused proposal.
  const recorded = requiresJsonEnvelope ? JSON.stringify({ json: text }) : text;
  return new TextEncoder().encode(recorded).length <= 4096
    ? JSON.parse(recorded)
    : { truncated: true };
}

/**
 * Decision: the inbox remembers the last 256 activations. A duplicate it did not admit joins this
 * owner's acceptance or run of that message without accepting it again; the fiber row's key in
 * PostgreSQL is what makes any duplicate harmless, so forgetting an entry is safe.
 */
export const PERCEPTION_INBOX_LIMIT = 256;

/**
 * Decision: a new message resumes and waits for its session's abandoned turn at most 3 times.
 * Each round claims the turn under a new attempt; one normally settles it. A turn whose three
 * resumptions fail the same way is poison: it ends failed with `turn_resume_failed`, which the run
 * records and the person sees, and the message is accepted. Resumptions that fail differently
 * (still changing, so possibly transient) leave the turn open and the message answered busy.
 */
const RESUME_ROUNDS = 3;

/** The outcome code of a turn ended because every resumption failed the same way. */
export const TURN_RESUME_FAILED = "turn_resume_failed";

/** Bounded, insertion-ordered dedupe of activation keys. */
export class PerceptionInbox {
  private readonly keys: string[];
  constructor(keys: readonly string[] = []) {
    this.keys = keys.slice(-PERCEPTION_INBOX_LIMIT);
  }
  /** Whether the activation is new; a duplicate is not admitted again. */
  admit(activation: DirectMessageActivation): boolean {
    const key = activationKey(activation);
    if (this.keys.includes(key)) return false;
    this.keys.push(key);
    if (this.keys.length > PERCEPTION_INBOX_LIMIT) this.keys.shift();
    return true;
  }
  snapshot(): readonly string[] {
    return [...this.keys];
  }
}

export function activationKey(activation: DirectMessageActivation): string {
  return `${activation.kind}:${activation.sessionId}:${activation.messageId}`;
}

/**
 * Runs turn fibers for one actor. Within the owner, an activation already running joins that run
 * (coalescing duplicate wakeups), and a session's turns run one after another on its lane while
 * other sessions' lanes run concurrently.
 */
export class TurnFibers {
  private readonly running: Map<string, Promise<TurnOutcome>>;
  private readonly lanes: Map<string, Promise<unknown>>;
  private readonly accepting: Map<string, Promise<TurnOutcome>>;
  private readonly live: Set<string>;
  /** An actor's ordinary and fixture-only hosts share the same admission and session lanes. */
  constructor(
    private readonly host: TurnFiberHost,
    shared?: TurnFibers,
  ) {
    this.running = shared?.running ?? new Map();
    this.lanes = shared?.lanes ?? new Map();
    this.accepting = shared?.accepting ?? new Map();
    this.live = shared?.live ?? new Set();
  }

  /** How many fibers this incarnation is running. */
  get active(): number {
    return this.running.size;
  }

  /**
   * Accepts a Caretaker message and runs its turn, streaming deltas to the first caller only. An
   * activation the perception inbox did not admit (a duplicate) joins this owner's acceptance or
   * run only after PostgreSQL verifies the exact input and normalized envelope. One this owner
   * is not handling falls to the fiber's key, which answers its stored receipt or resumes it.
   */
  talk(
    participant: ConversationParticipant,
    request: OwnerTalkRequest,
    emit: (frame: TalkStreamFrame) => void,
    admitted = true,
  ): Promise<TurnOutcome> {
    const key = activationKey({ kind: "direct_message", ...request });
    if (!admitted) {
      const joined = this.accepting.get(key) ?? this.running.get(key);
      if (joined !== undefined)
        return this.store((store) => store.acceptTurn(participant, request, this.host.holder)).then(
          (accepted) =>
            joined.catch((error: unknown) => {
              if (
                accepted.receipt !== undefined &&
                error instanceof ConversationRefusedError &&
                error.code === "conversation_muted"
              )
                return { receipt: accepted.receipt };
              throw error;
            }),
        );
    }
    const accepting = this.accept(participant, request, emit);
    this.accepting.set(key, accepting);
    void accepting
      .finally(() => {
        if (this.accepting.get(key) === accepting) this.accepting.delete(key);
      })
      .catch(() => undefined);
    return accepting;
  }

  private async accept(
    participant: ConversationParticipant,
    request: OwnerTalkRequest,
    emit: (frame: TalkStreamFrame) => void,
  ): Promise<TurnOutcome> {
    let accepted: Awaited<ReturnType<ConversationStore["acceptTurn"]>> | undefined;
    const failures: string[] = [];
    for (let round = 0; accepted === undefined; ++round) {
      try {
        accepted = await this.store((store) =>
          store.acceptTurn(participant, request, this.host.holder),
        );
      } catch (error) {
        // A paired turn cannot recover or spend on an unrelated turn already occupying its session.
        if (
          request.previewFixtureRunKey !== undefined ||
          !(error instanceof ConversationRefusedError && error.code === "conversation_busy")
        )
          throw error;
        // The session's open turn decides. One a live request is running here keeps the session
        // busy. One whose request died (its owner was lost) is resumed or joined here, and the new
        // message waits for it, then follows it, instead of being refused.
        const open = (
          await this.store((store) =>
            store.openTurns(participant, request.scope, this.host.actorId),
          )
        ).find((fiber) => fiber.sessionId === request.sessionId);
        // A declared run is resumed by its authenticated pair request, which checks both arms.
        if (open?.previewFixtureRunKey !== undefined) throw error;
        if (round >= RESUME_ROUNDS) {
          const poisoned =
            open !== undefined &&
            failures.length === RESUME_ROUNDS &&
            failures.every((failure) => failure === failures[0]);
          if (!poisoned) throw error;
          const ended = await this.store((store) =>
            store.endTurn(participant, open, "failed", TURN_RESUME_FAILED),
          );
          if (ended === undefined) throw error;
          failures.length = 0;
          continue;
        }
        if (open === undefined) continue;
        if (this.live.has(activationKey({ kind: "direct_message", ...open }))) throw error;
        await this.activate(participant, open).then(
          () => (failures.length = 0),
          (failure: unknown) => {
            // Compared only to see whether the failure repeats; the text never leaves.
            failures.push(
              failure instanceof Error ? `${failure.name}:${failure.message}` : String(failure),
            );
          },
        );
      }
    }
    if (accepted.receipt !== undefined) {
      const key = activationKey({ kind: "direct_message", ...request });
      if (!this.running.has(key)) {
        const finalizing = (
          await this.store((store) =>
            store.openTurns(participant, request.scope, this.host.actorId),
          )
        ).find(
          (fiber) =>
            fiber.sessionId === request.sessionId &&
            fiber.messageId === request.messageId &&
            fiber.phase === "finalizing",
        );
        if (finalizing !== undefined)
          await this.activate(participant, finalizing).catch((error: unknown) => {
            // Mute defers finalization, but cannot withdraw this authenticated committed receipt.
            if (!(error instanceof ConversationRefusedError && error.code === "conversation_muted"))
              throw error;
          });
      }
      return { receipt: accepted.receipt };
    }
    if (accepted.fiber.phase === "accepted")
      await this.host.checkpointed(accepted.fiber, "accepted");
    const key = activationKey({ kind: "direct_message", ...accepted.fiber });
    this.live.add(key);
    try {
      return await this.activate(participant, accepted.fiber, emit);
    } finally {
      this.live.delete(key);
    }
  }

  /** Runs, or joins, the fiber of an accepted turn. */
  activate(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    emit: (frame: TalkStreamFrame) => void = () => undefined,
  ): Promise<TurnOutcome> {
    const key = activationKey({ kind: "direct_message", ...fiber });
    const joined = this.running.get(key);
    if (joined !== undefined) return joined;
    const lane = this.lanes.get(fiber.sessionId) ?? Promise.resolve();
    const run = lane
      .catch(() => undefined)
      .then(() => this.host.durable(fiber, participant, () => this.run(participant, fiber, emit)));
    const settled = run.finally(() => {
      this.running.delete(key);
      if (this.lanes.get(fiber.sessionId) === settled) this.lanes.delete(fiber.sessionId);
    });
    this.running.set(key, settled);
    this.lanes.set(fiber.sessionId, settled);
    return settled;
  }

  /** Resume regular turns. A paired fixture needs its author to reauthorize both sessions. */
  async recover(
    participant: ConversationParticipant,
    scope: TurnFiber["scope"],
    actorId: string,
    ownerFor: (fiber: TurnFiber) => Promise<TurnFibers>,
    loaded?: readonly TurnFiber[],
  ): Promise<number> {
    const open = (
      loaded ?? (await this.store((store) => store.openTurns(participant, scope, actorId)))
    ).filter((fiber) => fiber.previewFixtureRunKey === undefined);
    for (const fiber of open) {
      const owner = await ownerFor(fiber);
      void owner.activate(participant, fiber).catch(() => undefined);
    }
    return open.length;
  }

  /** Whether the turn waits for an approval nobody has decided yet; read without claiming it. */
  private async awaitingApproval(
    participant: ConversationParticipant,
    fiber: TurnFiber,
  ): Promise<boolean> {
    const research = this.host.research;
    if (fiber.phase !== "approval_waiting" || research?.approvalState === undefined) return false;
    const call = (await this.store((store) => store.researchState!(participant, fiber))).calls.at(
      -1,
    );
    const proposal = await this.store((store) => store.commandProposal(participant, fiber));
    if (call === undefined || proposal === undefined) return false;
    return (await research.approvalState(participant, fiber, proposal, call)) === "waiting";
  }

  private async run(
    participant: ConversationParticipant,
    accepted: TurnFiber,
    emit: (frame: TalkStreamFrame) => void,
    rebuild = false,
  ): Promise<TurnOutcome> {
    // A turn still waiting for its approval is not claimed: a claim would open a new attempt and
    // run only to find the same wait, and a pending activation's alarm resumes it every second
    // (issue 674). The approval's decision wakes it.
    if (await this.awaitingApproval(participant, accepted)) return { refused: "conversation_busy" };
    let initialModelAttempt = false;
    let claimedInput: ClaimedTurnInput | undefined;
    let measured: PreparedModelStep | undefined;
    let guestSteering: string | undefined;
    let checkpoint: ClaimedTurnCheckpoint | undefined;
    let fiber: TurnFiber | undefined;
    try {
      // Refresh admission before claiming so the attempt records its canonical revision.
      const grants = await this.host.grants?.(participant, accepted);
      const policy = this.host.research?.policy;
      const price = this.host.priceGuestStep;
      const canPrice =
        policy &&
        price &&
        this.host.readyModelStep &&
        spokenTurn(accepted) &&
        !accepted.previewFixtureRunKey &&
        accepted.outcomeCode !== "provider_blocked";
      fiber = await this.store((store) =>
        store.claimTurn(
          participant,
          accepted,
          this.host.holder,
          this.host.capabilityRevision(),
          (input, running, recorded) => {
            checkpoint = recorded;
            claimedInput = input;
            initialModelAttempt = running === true;
          },
          rebuild,
          spokenTurn(accepted)
            ? {
                referral: async (message) => {
                  const crisis = await this.host.crisisReferral?.(participant, accepted, message);
                  if (!crisis || (await this.judgeReferral(crisis)) !== "referred") return null;
                  guestSteering = crisis.steering;
                  return crisis.referral;
                },
                ...(canPrice && {
                  price: async (
                    { session, caretakerMessages, input, prompt, said }: TurnInput,
                    context: GuestModelContext,
                  ) => {
                    const offer = price(input, prompt);
                    if (!offer) return;
                    if (this.host.prepare) {
                      if (!grants) return;
                      measured = await this.host
                        .prepare(
                          session,
                          caretakerMessages,
                          input,
                          prompt,
                          undefined,
                          guestSteering,
                          said,
                          { ...context, grants, withheld: offer.withheld },
                        )
                        .catch(() => undefined);
                      // Scene selection, for example, requires a published run.
                      if (!measured) return;
                    }
                    return {
                      ...offer,
                      maxModelSteps: policy.maxModelSteps,
                      maxCostMicrousd: policy.maxCostMicrousd,
                      reserveMicrousd: measured?.reserveMicrousd ?? policy.modelStepReserveMicrousd,
                      ...(measured?.call && { call: measured.call }),
                    };
                  },
                }),
              }
            : undefined,
        ),
      );
    } catch (error) {
      // Undo can archive the session before even the grant read. Only the matching
      // lease may end it. A temporary refusal leaves it available to the next claim.
      if (
        error instanceof ConversationRefusedError &&
        (error.code === "conversation_not_active" ||
          (rebuild && error.code !== "conversation_busy" && error.code !== "conversation_muted"))
      ) {
        await this.store((store) => store.endTurn(participant, accepted, "failed", error.code));
        return { refused: error.code };
      }
      if (rebuild) await this.store((store) => store.abandonAttempt(participant, accepted));
      throw error;
    }
    if (fiber === undefined) return this.settled(participant, accepted);
    await this.host.checkpointed(fiber, fiber.phase);
    let replyPrompt: string | undefined;
    try {
      for (;;) {
        const current: TurnFiber = fiber;
        let next: TurnFiber | undefined;
        switch (current.phase) {
          case "model_running": {
            if (claimedInput && "error" in claimedInput) throw claimedInput.error;
            const { session, caretakerMessages, input, prompt, said } =
              claimedInput ?? (await this.store((store) => store.turnInput(participant, current)));
            // A tool result changes the prompt for the next step.
            const ready =
              initialModelAttempt &&
              this.host.research &&
              current.outcomeCode !== "provider_blocked"
                ? this.host.readyModelStep
                : undefined;
            initialModelAttempt = false;
            const recorded = checkpoint;
            checkpoint = undefined;
            claimedInput = undefined;
            // A guest's talk is aloud, so the reply that is checked and kept is what is said.
            const sayable = (response: ConversationResponse) => {
              // An authored line can also be the fallback after a refused model call.
              if (
                response.sources?.some(({ record }) => record.kind === "script") &&
                !isSpeech(response.text)
              ) {
                const { sources: _, cut: _cut, ...rest } = response;
                response = { ...rest, text: scriptedMemoryAnswer([], 0) };
              }
              return spokenTurn(current) ? aloud(response) : response;
            };
            if (current.previewFixtureRunKey !== undefined) {
              // A recovered declared input must select the same local responder even if this owner now has production routes.
              const grant = await this.store(
                (store) =>
                  store.admitUsage?.(
                    participant,
                    current,
                    "model_call",
                    PAIRED_FIXTURE_MODEL,
                    "run_step",
                  ) ?? Promise.resolve(undefined),
              );
              if (
                !grant?.previewModel ||
                (grant.decision !== "admitted" && grant.cause !== "preview_model_budget_exhausted")
              )
                return {
                  refused:
                    grant?.cause === "branch_stopped" ? "branch_stopped" : "conversation_busy",
                };
              // The reservation and its decision survive loss of this actor before the reply.
              await this.host.checkpointed(current, "model_running:fixture_admission");
              const admitted = grant.decision === "admitted";
              const response: ConversationResponse = admitted
                ? {
                    ...scriptedConversationReply(
                      session,
                      caretakerMessages,
                      PAIRED_FIXTURE_INPUT,
                      false,
                      undefined,
                      promptCommunicationStyle(prompt),
                    ),
                    usage: { inputTokens: null, outputTokens: null, costMicrousd: null, calls: 1 },
                  }
                : {
                    text: "Model unavailable. I could not finish this turn.",
                    outcomeCode: "model_unavailable",
                    refusalCause: "preview_model_budget_exhausted",
                    usage: { inputTokens: 0, outputTokens: 0, costMicrousd: 0, calls: 0 },
                  };
              await this.store(
                (store) => store.beginModelTurn?.(participant, current) ?? Promise.resolve(),
              );
              next = await this.store((store) => store.answerTurn(participant, current, response));
              break;
            }
            replyPrompt = prompt;
            // The intent judge predates the run. Bind reply evidence to the published run.
            const referral = await this.referralTurn(participant, current, input, recorded);
            const steering = referral?.crisis?.steering;
            const deterministic = await this.host.deterministicResponse?.(participant, current, {
              session,
              caretakerMessages,
              input,
              prompt,
              said,
            });
            if (deterministic !== undefined) {
              next = await this.store((store) => {
                if (store.answerPolicyTurn === undefined)
                  throw new Error("policy turn persistence unavailable");
                return store.answerPolicyTurn(
                  participant,
                  current,
                  deterministic.evaluationId,
                  deterministic.text,
                );
              });
              break;
            }
            // How it knows what it last said is on record, so no model is asked (issue 1987).
            if (
              said.length > 0 &&
              !current.messageId.startsWith("activation:") &&
              asksHowKnown(input) &&
              (referral !== undefined ||
                (await this.host.turnsAway?.(participant, current)) !== true)
            ) {
              // Its claims stay those it explains, so that asking again explains them again.
              const first = (count: number) =>
                count === 0
                  ? { text: scriptedMemoryAnswer([], 0) }
                  : {
                      text: howKnownAnswer(said.slice(0, count)),
                      sources: said.slice(0, count),
                    };
              const answer = await this.checkedReply(
                referral,
                sayable({
                  ...first(said.length),
                  cut: { sentences: said.length, first },
                  usage: { inputTokens: 0, outputTokens: 0, costMicrousd: 0, calls: 0 },
                }),
              );
              next = await this.store((store) => store.answerTurn(participant, current, answer));
              break;
            }
            const authored =
              current.previewFixtureRunKey === undefined
                ? await this.host.authoredResponse?.(participant, current, {
                    session,
                    caretakerMessages,
                    input,
                    prompt,
                    said,
                    ...(referral && { referral: referral.item.text }),
                  })
                : undefined;
            if (authored !== undefined) {
              const reply = await this.checkedReply(referral, sayable(authored));
              next = await this.store((store) => store.answerTurn(participant, current, reply));
              break;
            }
            const modelInput = {
              session,
              caretakerMessages,
              input,
              prompt,
              said,
            };
            const autonomous = await this.host.beforeModel?.(participant, current, modelInput);
            const shadow = () =>
              this.host.shadowModel?.(participant, current, modelInput, autonomous === true);
            if (!ready)
              await this.store(
                (store) => store.beginModelTurn?.(participant, current) ?? Promise.resolve(),
              );
            let response: ConversationResponse | undefined;
            let initialAdmission: AdmissionAnswer | undefined;
            let prepared: PreparedModelStep | undefined;
            let reservePreviewRoute: (() => Promise<SpendAdmission>) | undefined;
            // A route beside the step's first (a fallback, or its reply's judge) reserves its own
            // worst case against what is left of the turn's cap.
            const reserveCost = async (reserveMicrousd: number): Promise<SpendAdmission> => {
              const policy = this.host.research?.policy;
              if (policy !== undefined) {
                const decision = await this.store((store) =>
                  store.reserveModelRoute!(participant, current, {
                    maxCostMicrousd: policy.maxCostMicrousd,
                    reserveMicrousd,
                  }),
                );
                if (decision === "cost_budget_exhausted")
                  return { admitted: false, cause: decision };
                // A fenced turn is not a spent budget: the step fails as unavailable and
                // the fenced answer is refused where it commits.
                if (decision !== "reserved") throw new Error(`model_route_${decision}`);
              }
              return { admitted: true };
            };
            const judge = admittedShadowDecider(
              this.host.replyJudge?.(participant, current),
              async () => {
                const ceiling = REPLY_JUDGE.maxCostMicrousd;
                const funded = await reserveCost(ceiling);
                if (!funded.admitted) return funded;
                // The space is asked again, with the step's own call still held.
                const admission = await this.host.admit?.(
                  participant,
                  current,
                  "model_call",
                  REPLY_JUDGE.model,
                  "reply_judge",
                );
                if (admission?.admitted === false) return admission;
                if (
                  this.host.reservePilotCall &&
                  !(await this.host.reservePilotCall(participant, current, ceiling))
                )
                  return { admitted: false, cause: "cost_budget_exhausted" };
                return { admitted: true };
              },
            );
            let fallbackRefusal: string | undefined;
            // A fallback route reserves its own worst case before it is tried (issue 349), and is one
            // more call to the space, held beside the step's own until the step's usage.
            const reserveFallback = async (reserveMicrousd: number): Promise<boolean> => {
              const funded = await reserveCost(reserveMicrousd);
              const route = funded.admitted
                ? await (reservePreviewRoute?.() ??
                    this.host.admit?.(
                      participant,
                      current,
                      "model_call",
                      undefined,
                      "run_fallback",
                    ))
                : undefined;
              const admission = route ?? funded;
              if (!admission.admitted && admission.cause !== "cost_budget_exhausted")
                fallbackRefusal = admission.cause;
              return admission.admitted;
            };
            const turn =
              current.runId === null
                ? undefined
                : { runId: current.runId, reserveFallback, ...(judge && { judge }) };
            // A provider refused this step before (issue 270) and marked the turn with its case: it
            // is answered without another model call, also after an owner was lost in between.
            if (current.outcomeCode === "provider_blocked")
              response = {
                text: "Model unavailable. I could not finish this turn.",
                plainReason: "answer not allowed",
                ...(this.host.research === undefined && !spokenTurn(current)
                  ? {}
                  : { outcomeCode: "model_unavailable" }),
              };
            if (response === undefined && this.host.research !== undefined) {
              const policy = this.host.research.policy;
              // A step that cannot be built falls back to `respond`, which fails the same way.
              prepared =
                (recorded?.spending ? measured : undefined) ??
                (await this.host
                  .prepare?.(session, caretakerMessages, input, prompt, turn, steering, said)
                  .catch(() => undefined));
              const reserveMicrousd = prepared?.reserveMicrousd ?? policy.modelStepReserveMicrousd;
              const limits = {
                maxModelSteps: policy.maxModelSteps,
                maxCostMicrousd: policy.maxCostMicrousd,
                reserveMicrousd,
              };
              const result =
                ready && recorded
                  ? await ready(
                      participant,
                      current,
                      limits,
                      recorded.promptEpoch,
                      recorded.spending,
                    )
                  : await this.store((store) =>
                      store.reserveModelStep!(participant, current, limits),
                    );
              if (result === "outdated") {
                // One fresh claim per dispatch. Never send a twice-invalidated prompt.
                if (rebuild) {
                  await this.store((store) => store.abandonAttempt(participant, current));
                  return { refused: "conversation_busy" };
                }
                return this.run(participant, current, emit, true);
              }
              if (typeof result !== "string") initialAdmission = result;
              const reserved = typeof result === "string" ? result : "reserved";
              if (reserved === "fenced") return this.settled(participant, current);
              if (reserved !== "reserved") {
                response = {
                  text: `Research stopped: ${reserved}. No further action was taken.`,
                  outcomeCode: reserved,
                };
              }
            }
            if (response === undefined) {
              const admission =
                initialAdmission ?? (await this.host.admit?.(participant, current, "model_call"));
              if (admission?.admitted) reservePreviewRoute = admission.reservePreviewRoute;
              if (admission?.admitted === false)
                response = {
                  text:
                    admission.cause === "preview_model_budget_exhausted"
                      ? "Model unavailable. I could not finish this turn."
                      : `Usage refused: ${admission.cause}. No model was called.`,
                  outcomeCode:
                    admission.cause === "preview_model_budget_exhausted"
                      ? "model_unavailable"
                      : "usage_refused",
                  usage: {
                    inputTokens: 0,
                    outputTokens: 0,
                    costMicrousd: 0,
                    cachedInputTokens: 0,
                    cacheWriteInputTokens: 0,
                    reasoningTokens: 0,
                    calls: 0,
                  },
                  refusalCause: admission.cause,
                };
            }
            let shadows: Promise<void> | undefined;
            try {
              if (response === undefined) {
                if (
                  (reservePreviewRoute || this.host.reservePilotCall) &&
                  prepared === undefined &&
                  this.host.prepare
                ) {
                  prepared = await this.host.prepare(
                    session,
                    caretakerMessages,
                    input,
                    prompt,
                    turn,
                    steering,
                    said,
                  );
                }
                if (
                  this.host.reservePilotCall &&
                  (prepared === undefined ||
                    !(await this.host.reservePilotCall(
                      participant,
                      current,
                      prepared.reserveMicrousd,
                    )))
                ) {
                  response = {
                    text: "Model cost budget exhausted. No model was called.",
                    outcomeCode: "cost_budget_exhausted",
                  };
                } else {
                  const answer =
                    prepared === undefined
                      ? this.host.respond(
                          session,
                          caretakerMessages,
                          input,
                          prompt,
                          turn,
                          steering,
                          said,
                        )
                      : prepared.send(
                          reserveFallback,
                          turn,
                          recorded?.boundStep && {
                            ...recorded.boundStep,
                            leaseEpoch: current.leaseEpoch,
                          },
                        );
                  // Dispatch first. Join both before advancing the fiber that owns the evidence.
                  shadows = shadow();
                  response = await answer;
                }
                if (fallbackRefusal !== undefined) {
                  response = {
                    ...response,
                    text:
                      fallbackRefusal === "preview_model_budget_exhausted"
                        ? "Model unavailable. I could not finish this turn."
                        : `Usage refused: ${fallbackRefusal}. No fallback model was called.`,
                    outcomeCode:
                      fallbackRefusal === "preview_model_budget_exhausted"
                        ? "model_unavailable"
                        : "usage_refused",
                    refusalCause: fallbackRefusal,
                  };
                }
              }
            } catch (error) {
              if (
                this.host.research === undefined &&
                autonomous !== true &&
                (await this.host.plainLine?.(participant, current)) === undefined
              )
                throw error;
              // Provider exception text can contain prompts or credentials; only a fixed state leaves.
              response = {
                text: "Model unavailable. I could not finish this turn.",
                outcomeCode: "model_unavailable",
              };
            } finally {
              // A refused step still owes shadow evidence even without a provider call.
              await (shadows ?? shadow());
            }
            if (response.providerBlocked) {
              const { providerBlocked: _, ...rest } = response;
              response = rest;
              await this.host.providerBlocked?.(participant, current);
            }
            if (this.host.research !== undefined) {
              if (
                response.command !== undefined &&
                !/^[!-~]{1,4096}$/u.test(response.command.capability)
              )
                response = {
                  text: "Model unavailable. The model returned an invalid tool proposal.",
                  plainReason: "answer not allowed",
                  outcomeCode: "model_unavailable",
                  ...(response.usage === undefined ? {} : { usage: response.usage }),
                };
              const state = await this.store((store) => store.researchState!(participant, current));
              response = { ...response, text: citedReply(response.text, state.calls) };
            }
            const reply = await this.checkedReply(referral, sayable(response));
            const plain =
              reply.outcomeCode === undefined
                ? undefined
                : await this.host.plainLine?.(participant, current, referral !== undefined);
            const { cut: _, ...unsaid } = reply;
            const answer =
              plain === undefined
                ? reply
                : sayable({
                    ...unsaid,
                    plainReason:
                      reply.plainReason ??
                      (reply.refusalCause === "usage_budget_exhausted" ||
                      reply.refusalCause === "preview_model_budget_exhausted" ||
                      reply.outcomeCode === "cost_budget_exhausted" ||
                      reply.outcomeCode === "model_steps_exhausted"
                        ? "budget spent"
                        : "call failed"),
                    text: plain,
                    sources: authoredSources(plain, current.actorId),
                  });
            next = await this.store((store) => store.answerTurn(participant, current, answer));
            break;
          }
          case "proposal_validating": {
            // A document proposal is validated where it commits, with the turn (issue 17). A
            // capability call is decided here, against the grants, before anything executes.
            const proposal = await this.store((store) =>
              store.commandProposal(participant, current),
            );
            if (proposal === undefined) {
              next = await this.store((store) =>
                store.advanceTurn(participant, current, "committing"),
              );
              break;
            }
            // Existing world-command behavior stays on its ordinary Journal path. A read gets
            // a durable identity before admission or Queue publication can happen.
            if (
              this.host.research !== undefined &&
              proposal.capability !== "world.command" &&
              !SELF_CAPABILITIES.has(proposal.capability)
            ) {
              const state = await this.store((store) => store.researchState!(participant, current));
              if (state.calls.length >= this.host.research.policy.maxCalls) {
                next = await this.store((store) =>
                  store.stopResearch!(
                    participant,
                    current,
                    "tool_calls_exhausted",
                    citedReply(
                      "Research stopped: tool_calls_exhausted. No further action was taken.",
                      state.calls,
                    ),
                  ),
                );
              } else {
                const digest = await crypto.subtle.digest(
                  "SHA-256",
                  new TextEncoder().encode(
                    JSON.stringify([
                      current.scope.tenantId,
                      current.sessionId,
                      current.messageId,
                      state.calls.length + 1,
                    ]),
                  ),
                );
                const callId = `tool:${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
                next = await this.store((store) =>
                  store.waitForTool!(participant, current, {
                    callId,
                    effectId: callId,
                    capability: proposal.capability,
                  }),
                );
              }
              break;
            }
            // Decided while the store holds the turn: a cancel and the submission exclude each other.
            next = await this.store((store) =>
              store.recordCommand(participant, current, () =>
                this.decideCommand(participant, current, proposal),
              ),
            );
            break;
          }
          case "approval_waiting":
          case "tool_waiting": {
            const state = await this.store((store) => store.researchState!(participant, current));
            const call = state.calls.at(-1);
            const proposal = await this.store((store) =>
              store.commandProposal(participant, current),
            );
            if (call === undefined || proposal === undefined || this.host.research === undefined)
              throw new Error("tool checkpoint unavailable");
            const approval = await this.host.research.approvalState?.(
              participant,
              current,
              proposal,
              call,
            );
            if (approval === "waiting") {
              if (current.phase === "tool_waiting") {
                next = await this.store((store) => store.waitForApproval!(participant, current));
                break;
              }
              return { refused: "conversation_busy" };
            }
            if (
              approval === "denied" ||
              approval === "expired" ||
              approval === "revoked" ||
              approval === "approver_unconfigured"
            ) {
              const code = approval === "approver_unconfigured" ? approval : `approval_${approval}`;
              next = await this.store((store) =>
                store.completeTool!(participant, current, {
                  ...call,
                  status: "refused",
                  code,
                  text: `Tool refused: ${code}`,
                  costMicrousd: 0,
                }),
              );
              break;
            }
            if (current.phase === "approval_waiting") {
              // Losing trusted approval composition must never turn a durable wait into permission.
              if (approval !== "approved" && approval !== "preview_blocked")
                return { refused: "conversation_busy" };
              next = await this.store((store) => store.resumeAfterApproval!(participant, current));
              break;
            }
            if (call.approvalRequired && approval !== "approved" && approval !== "preview_blocked")
              return { refused: "conversation_busy" };
            // A call re-entered after its intent was recorded was admitted on its first pass.
            const admission =
              this.host.admit === undefined ||
              (await this.host.research.toolIntended?.(participant, current, call))
                ? undefined
                : await this.host.admit(participant, current, "tool_call", call.capability);
            if (admission?.admitted === false) {
              next = await this.store((store) =>
                store.completeTool!(participant, current, {
                  ...call,
                  status: "refused",
                  code: "usage_refused",
                  text: `Tool refused: usage_refused (${admission.cause})`,
                  costMicrousd: 0,
                  refusalCause: admission.cause,
                }),
              );
              break;
            }
            emit({
              type: "tool",
              callId: call.callId,
              capability: call.capability,
              status: "queued",
            });
            const result = await this.host.research.executeTool(
              participant,
              current,
              proposal,
              call,
            );
            if (
              result?.status !== "refused" &&
              result?.status !== "simulated" &&
              (await this.host.research.waitForToolStart?.(participant, current, call))
            )
              emit({
                type: "tool",
                callId: call.callId,
                capability: call.capability,
                status: "using",
              });
            if (result === undefined || result.status === "waiting")
              return { refused: "conversation_busy" };
            next = await this.store((store) =>
              store.completeTool!(participant, current, {
                ...result,
                status: result.status as Exclude<TurnToolCall["status"], "waiting">,
              }),
            );
            emit({
              type: "tool",
              callId: call.callId,
              capability: call.capability,
              status:
                result.status === "succeeded" || result.status === "simulated"
                  ? "completed"
                  : "failed",
            });
            break;
          }
          case "tool_completed":
            next = await this.store((store) => store.resumeAfterTool!(participant, current));
            break;
          case "committing": {
            // A skill the reply proposes may list only the capabilities the actor holds this turn.
            const capabilities =
              current.proposalArtifactId === null
                ? undefined
                : (await this.host.grants?.(participant, current))?.available();
            next = await this.store((store) =>
              store.commitTurn(participant, current, capabilities),
            );
            if (next !== undefined) {
              // Text leaves the actor only after the reply and its governed reservation commit.
              fiber = next;
              const committed = next;
              const receipt = await this.store((store) =>
                store.turnReceipt(participant, committed),
              );
              try {
                if (committed.previewFixtureRunKey === undefined)
                  this.host.afterReply?.(participant, committed, receipt.reply.text, replyPrompt);
              } catch {}
              const words = receipt.reply.text.split(/(?<= )/u);
              for (const [index, text] of words.entries()) {
                emit({ type: "delta", text });
                if (index === 0) await this.host.checkpointed(next, "model_running:streaming");
              }
            }
            break;
          }
          case "finalizing":
            next = await this.store((store) => store.endTurn(participant, current, "completed"));
            break;
          default:
            return this.settled(participant, current);
        }
        if (next === undefined) return this.settled(participant, current);
        fiber = next;
        if (fiber.phase !== "completed") await this.host.checkpointed(fiber, fiber.phase);
      }
    } catch (error) {
      const failing = fiber;
      if (error instanceof ActivationGateBlockedError && error.status === "noop") {
        await this.store((store) => store.cancelTurn(participant, failing));
        throw error;
      }
      if (!(error instanceof ConversationRefusedError)) {
        // The attempt is recorded as failed at once; the turn stays open for its next claim.
        await this.store((store) => store.abandonAttempt(participant, failing)).catch(
          () => undefined,
        );
        throw error;
      }
      await this.store((store) => store.endTurn(participant, failing, "failed", error.code));
      return { refused: error.code };
    }
  }

  /**
   * What became of a capability call: refused by the grants, submitted as an ordinary command, or
   * executed as one of the actor's self capabilities. The record carries the deciding grant, the
   * call's arguments and its result as run evidence.
   */
  private async decideCommand(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    proposal: StoredCommandProposal,
  ): Promise<TurnCommandRecord> {
    const grants = await this.host.grants?.(participant, fiber);
    if (grants === undefined || this.host.submitCommand === undefined)
      throw new Error("capability context unavailable");
    const held = grants.grants.find((grant) => grant.capability === proposal.capability);
    const definition =
      grants.availableDefinitions().find((d) => d.name === proposal.capability) ??
      CAPABILITY_REGISTRY.get(proposal.capability);
    const evidence = async (result: unknown): Promise<CapabilityEvidence> => ({
      grant:
        held === undefined
          ? null
          : {
              capability: held.capability,
              callsPerTurn: held.callsPerTurn,
              requiredRuntimeGrant: definition?.requiredRuntimeGrant ?? "",
            },
      arguments: await recordedArguments(proposal.capability, proposal.input),
      result,
    });
    const decision = grants.authorize(proposal);
    if (!decision.accepted)
      return {
        capability: proposal.capability,
        commandId: null,
        status: "refused",
        code: decision.code,
        summary: `Refused before the world: ${decision.code}`,
        evidence: await evidence({ refused: decision.code }),
      };
    if (
      decision.definition.remoteMcp === undefined &&
      SELF_CAPABILITIES.has(decision.definition.name) &&
      this.host.executeSelf !== undefined
    ) {
      const outcome = await this.host.executeSelf(
        participant,
        fiber,
        proposal,
        decision.definition,
        decision.input,
      );
      return {
        capability: proposal.capability,
        commandId: null,
        status: outcome.status,
        code: outcome.code,
        summary: outcome.summary,
        evidence: await evidence(outcome.result),
      };
    }
    // Other reads have no executor on this path; only a world command acts.
    if (
      decision.definition.remoteMcp !== undefined ||
      decision.definition.effect !== "world_command"
    )
      return {
        capability: proposal.capability,
        commandId: null,
        status: "refused",
        code: "not_executable",
        summary: "Refused before the world: not_executable",
        evidence: await evidence({ refused: "not_executable" }),
      };
    const { type, ...fields } = decision.input as { type: string } & Record<
      string,
      string | readonly string[]
    >;
    const record = await this.host.submitCommand(participant, fiber, proposal, { type, fields });
    return {
      ...record,
      evidence: await evidence({
        commandId: record.commandId,
        status: record.status,
        code: record.code,
      }),
    };
  }

  /** The outcome of a turn this holder no longer moves: finished, or moved on by another. */
  private async settled(
    participant: ConversationParticipant,
    fiber: TurnFiber,
  ): Promise<TurnOutcome> {
    const status = await this.store((store) => store.turnStatus(participant, fiber));
    if (status.phase === "completed")
      return { receipt: await this.store((store) => store.turnReceipt(participant, fiber)) };
    if (status.phase === "cancelled") return { refused: "turn_cancelled" };
    const code = status.outcomeCode;
    if (code !== null && code in CONVERSATION_REFUSAL_STATUS)
      return { refused: code as ConversationRefusedError["code"] };
    return { refused: "conversation_busy" };
  }

  private store<T>(operation: (store: ConversationStore) => Promise<T>): Promise<T> {
    return this.host.stores(operation);
  }

  /**
   * A human turn's crisis-referral decision (issue 268) after claim. The durable decision
   * is read first: a recorded one, also another holder's or an earlier attempt's, is reused, and a
   * recorded referral still replaces the reply when this attempt cannot regain the world's steering
   * or reply judge. An undecided turn whose referral cannot be resolved (no trusted context, the
   * policy unreadable) throws, so the attempt is abandoned and the turn waits for one that can judge
   * it. A guest judgement lost before publication is still due. Once a post-claim reservation
   * is durable, a later holder records a lost dispatch as unjudged. Undefined when it is not a referral turn.
   */
  private async referralTurn(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    message: string,
    checkpoint?: ClaimedTurnCheckpoint,
  ): Promise<ReferralTurn | undefined> {
    if (this.host.crisisReferral === undefined) return undefined;
    // An absent decision in a claimed snapshot means the judgement is still due.
    const decided = checkpoint
      ? checkpoint.referral
      : await this.store((store) => store.readTurnReferral(participant, fiber));
    if (decided === null) return undefined;
    let crisis: TurnCrisisReferral | undefined;
    try {
      crisis = await this.host.crisisReferral(participant, fiber, message);
    } catch (error) {
      if (decided !== undefined) return { item: decided, crisis: undefined };
      throw error;
    }
    if (decided !== undefined) return { item: decided, crisis };
    if (crisis === undefined) return undefined;
    const policy = crisis;
    let outcome: CrisisReferralOutcome = "unjudged";
    if (await this.store((store) => store.reserveTurnReferral(participant, fiber))) {
      outcome = await this.judgeReferral(policy);
    }
    const recorded = await this.store((store) =>
      store.recordTurnReferral(participant, fiber, outcome === "referred" ? policy.referral : null),
    );
    return recorded ? { item: recorded, crisis: policy } : undefined;
  }

  private async judgeReferral(policy: TurnCrisisReferral) {
    let outcome: CrisisReferralOutcome;
    try {
      outcome = await policy.judge();
    } catch {
      outcome = "unjudged";
    }
    policy.count(outcome);
    return outcome;
  }

  /**
   * In a referral turn, a reply that is not judged safe is replaced by the recorded referral text;
   * without the world's reply judge, every reply is.
   */
  private async checkedReply(
    referral: ReferralTurn | undefined,
    response: ConversationResponse,
  ): Promise<ConversationResponse> {
    if (referral === undefined || response.outcomeCode !== undefined) return response;
    let safe = false;
    try {
      // The referral's own words need no judge.
      safe =
        response.text !== referral.item.text &&
        (await referral.crisis?.replySafe(response.text)) === true;
    } catch {
      safe = false;
    }
    if (safe) return response;
    referral.crisis?.count("reply_replaced");
    return {
      text: referral.item.text,
      ...(response.usage === undefined ? {} : { usage: response.usage }),
      ...(response.groundedRevision === undefined
        ? {}
        : { groundedRevision: response.groundedRevision }),
    };
  }
}

interface ReferralTurn {
  readonly item: ConversationReferral;
  /** Undefined when a recorded referral's attempt could not regain the world's policy. */
  readonly crisis: TurnCrisisReferral | undefined;
}

export class ActivationGateBlockedError extends Error {
  constructor(readonly status: "deferred" | "noop") {
    super(`activation ${status} before model escalation`);
    this.name = "ActivationGateBlockedError";
  }
}
