import type {
  BrowserScope,
  ConversationChannel,
  ConversationReferral,
  ConversationSession,
  ConversationTranscript,
  ObjectId,
  OfferChoice,
  OfferChooseRequest,
  OfferList,
  OfferShowRequest,
  ReplySource,
  SourceIdentityAssertion,
  TalkReceipt,
  TalkRequest,
  TurnPhase,
  TurnRequest,
  TurnStatus,
  TurnUsageAdmissionSource,
  UsageAdmissionRequestBody,
  UsageBudget,
  UsageRefusalCause,
  VoiceMode,
  WorldPersonaId,
} from "@clockgrove/contracts";

import type { ActivationConfiguration } from "./activations.js";
import type { DocumentProposal } from "./cognition.js";
import type { ShadowDecider } from "./decision-shadow.js";
import type { RuntimeAuthorizationContext } from "./persistence.js";

/** The participant a conversation call acts for: the authorized principal and their world persona. */
export interface ConversationParticipant extends RuntimeAuthorizationContext {
  readonly personaId: WorldPersonaId;
  readonly sourceIdentityAssertion?: SourceIdentityAssertion;
}

/** What the store needs to open a session; the caller has already checked the addressed actor. */
export interface OpenConversation {
  readonly scope: BrowserScope;
  readonly actorId: ObjectId;
  readonly voiceMode: VoiceMode;
  readonly title?: string;
  readonly channel?: ConversationChannel;
  readonly threadId?: string;
  /** Guest speech the addressed resident heard in this place. */
  readonly heardEventId?: string | undefined;
}

/**
 * The answer a turn records. It sees only the number of Caretaker messages its own session will
 * hold once this one is stored; it never sees another session.
 */
export type ConversationResponder = (
  session: ConversationSession,
  caretakerMessages: number,
  input: string,
  /** The turn's assembled prompt: its protected, governed and untrusted context sections. */
  prompt: string,
  /** The run the turn's attempt records, when it has one; its model calls' evidence names it. */
  turn?: {
    readonly runId: string;
    /** Local owner whose save settles this call. */
    readonly owner?: ConversationParticipant;
    /** Judges what a model phrased before it is sent; without one, nothing it phrased is. */
    readonly judge?: ShadowDecider;
    /** Asked before each fallback route of the model step is tried; false ends the step there. */
    readonly reserveFallback?: (microusd: number) => Promise<boolean>;
  },
  /** The world's crisis-referral steering for this turn's reply (issue 268). */
  steering?: string,
  /** What the character last said about the world in this session, with its sources. */
  said?: readonly ReplySource[],
) => ConversationResponse | Promise<ConversationResponse>;

/** What a judge says of one sentence a model phrased (`docs/protocols/answer-grounding.md`). */
export type SentenceVerdict = "supported" | "unsupported" | "no_claim" | "unsourced";

export interface JudgedSentence {
  readonly text: string;
  /** The key of the record the model named for it. */
  readonly source?: string;
  /** `no_record`: its key names no record the speaker was given. `unjudged`: no judge answered. */
  readonly verdict: SentenceVerdict | "no_record" | "unjudged";
}

/**
 * The model's answer: its reply, and at most one proposal: a document change (issue 17) or a
 * capability call (issue 19). Neither is authority; each is decided where it commits.
 */
export interface ConversationResponse {
  readonly text: string;
  /** Trusted responder metadata: the scene revision actually supplied to this model step. */
  readonly groundedRevision?: string;
  readonly groundingUncertainty?: "unknown" | "uncertain" | "withheld";
  /** How the character knows each thing `text` says about the world; absent when it says none. */
  readonly sources?: readonly ReplySource[];
  /** Each sentence a model phrased and what became of it, recorded with the turn and never sent. */
  readonly judged?: readonly JudgedSentence[];
  /** The reply cut after its first sentences, for a talk aloud, where a reply has a limit. */
  readonly cut?: {
    readonly sentences: number;
    first(count: number): Pick<ConversationResponse, "text" | "sources">;
  };
  /**
   * In a talk aloud, how many of its sentences `text` says, from the first, and for each line it is
   * said in, how many of `sources` have their claim said in full by that line's end.
   */
  readonly spoken?: { readonly sentences: number; readonly claims: readonly number[] };
  /** Owner evidence for a spoken turn answered with the author's line. */
  readonly plainReason?: "models off" | "budget spent" | "call failed" | "answer not allowed";
  /** System failure/bound marker; never derived from model or tool text. */
  readonly outcomeCode?: string;
  readonly proposal?: DocumentProposal;
  readonly command?: CapabilityCall;
  /** The model call's measured usage; absent for the free fixture. */
  readonly usage?: ModelUsage;
  /** Why admission refused the call (`outcomeCode` is `usage_refused`); named in the run's step. */
  readonly refusalCause?: string;
  /** The provider refused the model call (issue 270): the turn opens a `provider_block` case. */
  readonly providerBlocked?: true;
}

/** The answer of the budgets and the admission hook's registration, before the hook is asked. */
export interface UsageAdmissionGrant {
  readonly budgetSnapshots?: readonly (Pick<UsageBudget, "scope" | "quantity" | "period"> & {
    readonly limit: string;
    readonly use: string;
  })[];
  readonly previewModel?: true;
  readonly decision: "admitted" | "refused";
  readonly cause: UsageRefusalCause | null;
  readonly hook: { readonly hookId: string; readonly url: string } | null;
  readonly admission: UsageAdmissionRequestBody["admission"];
}

export interface ModelUsage {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly costMicrousd: number | null;
  /** Parts of `inputTokens`: read from and written to the provider's prompt cache. */
  readonly cachedInputTokens?: number | null;
  readonly cacheWriteInputTokens?: number | null;
  /** A part of `outputTokens`. */
  readonly reasoningTokens?: number | null;
  /** Provider calls the gateway made across every route attempt. */
  readonly calls?: number | null;
}

/** A capability the model proposes to call, undecided: the registry's grants decide it. */
export interface CapabilityCall {
  readonly capability: string;
  readonly input: unknown;
  /** The partition revision the actor perceived when it proposed: the command's expected one. */
  readonly expectedRevision?: string;
}

/** A command proposal as checkpointed with the answer; `issuedAt` keeps a retried command's bytes. */
export interface StoredCommandProposal extends CapabilityCall {
  readonly issuedAt: string;
}

/** What became of a turn's command proposal, recorded as its run's `world_command_proposal` step. */
export interface TurnCommandRecord {
  readonly capability: string;
  readonly commandId: string | null;
  readonly status: "committed" | "refused";
  /** A stable `[a-z_]` reason when refused. */
  readonly code: string | null;
  readonly summary: string;
  /** The grant that decided the call, its arguments and its result, recorded on the run step. */
  readonly evidence?: CapabilityEvidence;
}

/** Bounded run evidence of one decided capability call (issue 322). */
export interface CapabilityEvidence {
  readonly grant: {
    readonly capability: string;
    readonly callsPerTurn: number;
    readonly requiredRuntimeGrant: string;
  } | null;
  readonly arguments: unknown;
  readonly result: unknown;
}

export interface TurnToolCall {
  /** Set only by trusted approval checkpointing; survives the transition back to tool_waiting. */
  readonly approvalRequired?: boolean;
  readonly callId: string;
  readonly effectId: string;
  readonly capability: string;
  readonly status: "waiting" | "succeeded" | "failed" | "uncertain" | "refused" | "simulated";
  readonly code: string | null;
  /** Sanitized, untrusted evidence only; stored in an encrypted artifact. */
  readonly text: string;
  readonly resultArtifactId: string | null;
  readonly grantId: string | null;
  readonly queueLatencyMs?: number | null;
  readonly costMicrousd?: number | null;
  /** Why admission refused the call (`code` is `usage_refused`); named in the run's tool step. */
  readonly refusalCause?: string;
}
export interface TurnResearchState {
  readonly modelSteps: number;
  readonly reservedModelMicrousd: number;
  readonly knownCostMicrousd: number;
  readonly unknownCostCount: number;
  readonly calls: readonly TurnToolCall[];
}
export interface TurnModelStepLimits {
  readonly maxModelSteps: number;
  readonly maxCostMicrousd: number;
  readonly reserveMicrousd: number;
}
export type TurnModelStepReservation =
  "reserved" | "model_steps_exhausted" | "cost_budget_exhausted" | "fenced";

/**
 * Canonical private conversations. Every call is scoped to the participant: a session of another
 * principal, tenant, world or timeline, or a deleted one, is not found.
 */
/**
 * A claimed `scene.reference` decision's usage, sent or not (zero calls), metered as its own
 * `scene_reference` event.
 */
export interface SceneReferenceUsage {
  readonly status: "succeeded" | "failed";
  readonly calls: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly costMicrousd: number | null;
}

export type LoadedTalk = Pick<ConversationSession, "sessionId" | "disclosure">;

export interface ConversationStore {
  loadTalk(
    participant: ConversationParticipant,
    input: OpenConversation,
    candidate?: string,
  ): Promise<LoadedTalk>;
  open(participant: ConversationParticipant, input: OpenConversation): Promise<ConversationSession>;
  list(
    participant: ConversationParticipant,
    scope: BrowserScope,
    actorId?: ObjectId,
  ): Promise<readonly ConversationSession[]>;
  read(
    participant: ConversationParticipant,
    scope: BrowserScope,
    sessionId: string,
    afterSequence: number,
    limit: number,
  ): Promise<ConversationTranscript>;
  title(
    participant: ConversationParticipant,
    scope: BrowserScope,
    sessionId: string,
    title: string,
  ): Promise<ConversationSession>;
  archive(
    participant: ConversationParticipant,
    scope: BrowserScope,
    sessionId: string,
    archived: boolean,
  ): Promise<ConversationSession>;
  delete(
    participant: ConversationParticipant,
    scope: BrowserScope,
    sessionId: string,
  ): Promise<void>;
  /**
   * The offers the session's actor presents (issue 329, `docs/protocols/usage.md`, "Offers"),
   * shown to the participant: each is recorded as shown in the session once.
   */
  showOffers(participant: ConversationParticipant, request: OfferShowRequest): Promise<OfferList>;
  /** Records the participant's choice of an offer shown in the session, once. */
  chooseOffer(
    participant: ConversationParticipant,
    request: OfferChooseRequest,
  ): Promise<OfferChoice>;
  /**
   * The moderation refusal a turn of this message would meet now, for a caller that answers for the
   * actor without one: a sanction, whose warning this delivers, or a mute.
   */
  turnModeration(
    participant: ConversationParticipant,
    scope: BrowserScope,
    actorId: ObjectId,
    sessionId: string | null,
    messageId: string,
  ): Promise<ConversationRefusalCode | undefined>;
  /**
   * Accepts a Caretaker message as a turn: its stored receipt when it already
   * committed, or its fiber, new or the one an earlier delivery of the same message accepted.
   */
  acceptTurn(
    participant: ConversationParticipant,
    request: OwnerTalkRequest,
    holder?: string,
  ): Promise<TurnAcceptance>;
  /**
   * Claims the turn for an owner incarnation: a new lease epoch, and a new run unless the turn has
   * already committed. The previous holder's open run is abandoned. Undefined when it is finished.
   */
  claimTurn(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    holder: string,
    capabilityRevision: number,
    /** Owner-local handoff after commit, only when this claim enters the model. */
    onModelInput?: ReceiveClaimedTurn,
    /** Rebuild only the still-owned attempt after prompt invalidation. */
    rebuild?: boolean,
    guest?: GuestTurnPreparation,
  ): Promise<TurnFiber | undefined>;
  /** The actor a session addresses: the owner its turns route to. */
  actorOf(
    participant: ConversationParticipant,
    scope: BrowserScope,
    sessionId: string,
  ): Promise<string>;
  /** Checkpoints the next phase; undefined when the lease or phase moved on (fenced). */
  advanceTurn(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    to: TurnPhase,
  ): Promise<TurnFiber | undefined>;
  /** What the turn's model reads: its session, its Caretaker message count and its input text. */
  turnInput(participant: ConversationParticipant, fiber: TurnFiber): Promise<TurnInput>;
  /**
   * Records the turn's crisis-referral decision once: the referral it raises, or null for none.
   * Returns the stored decision, so a retry or recovery reuses the first one recorded. The first
   * record is fenced by the fiber's lease epoch and phase: a holder a newer claim or a cancel has
   * overtaken records nothing and gets undefined while no decision is recorded.
   */
  recordTurnReferral(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    referral: ConversationReferral | null,
  ): Promise<ConversationReferral | null | undefined>;
  /**
   * Reserves the turn's one crisis-referral judgement before its provider call: true only for the
   * first holder to reserve it, fenced by the fiber's lease epoch and phase, while no decision is
   * recorded. Any later holder records its decision without a judgement, so a turn's detection
   * spend is one call however often its owner changes.
   */
  reserveTurnReferral(participant: ConversationParticipant, fiber: TurnFiber): Promise<boolean>;
  /** The turn's recorded referral decision; undefined while it has not been decided. */
  readTurnReferral(
    participant: ConversationParticipant,
    fiber: TurnFiber,
  ): Promise<ConversationReferral | null | undefined>;
  /**
   * The turn's `scene.reference` state (issue 1754): its recorded picks, undefined while none are
   * recorded, and whether a decision was claimed. A storage failure throws, never reads as undecided.
   */
  readTurnSceneReference?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
  ): Promise<{ readonly picks?: readonly string[]; readonly claimed: boolean }>;
  /**
   * Claims the turn's one `scene.reference` decision before its call, fenced by the lease epoch,
   * with its dispatch identity (the claiming lease, its run and the model `resource`): `taken`
   * once any owner claimed it. With `maxCostMicrousd` (a research turn) it reserves
   * `reserveMicrousd` against the turn's cost cap, or answers `cost_budget_exhausted`.
   */
  claimTurnSceneReference?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    limits: {
      readonly maxCostMicrousd?: number;
      readonly reserveMicrousd: number;
      readonly resource: string;
    },
  ): Promise<"claimed" | "taken" | "cost_budget_exhausted" | "fenced">;
  /**
   * Records the decision the fiber's lease claimed, once: its own `scene_reference` usage event
   * (one call at most, a sent call only under its admission), which settles that admission, and,
   * while the lease still holds the turn's model step, its picks and its cost against the turn's
   * reservation. Returns the turn's recorded picks: an earlier record wins.
   */
  recordTurnSceneReference?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    picks: readonly string[],
    usage: SceneReferenceUsage,
  ): Promise<readonly string[]>;
  /** Reads the admission of a completed declared turn in the participant's session. */
  fixtureAdmission?(
    participant: ConversationParticipant,
    scope: BrowserScope,
    sessionId: string,
    runKey: string,
  ): Promise<"admitted" | "preview_model_budget_exhausted" | undefined>;
  /** Records the model step for this attempt. */
  beginModelTurn?(participant: ConversationParticipant, fiber: TurnFiber): Promise<void>;
  submitPolicyTurn?<T>(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    submit: () => Promise<T>,
  ): Promise<T | undefined>;
  answerPolicyTurn?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    evaluationId: string,
    text: string,
    input: TurnInput,
  ): Promise<(TurnFiber & { readonly receipt?: TalkReceipt }) | undefined>;
  answerTurn(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    response: ConversationResponse,
    /** Supply the current input to build the committed receipt without a reread. */
    input?: TurnInput,
  ): Promise<(TurnFiber & { readonly receipt?: TalkReceipt }) | undefined>;
  /** The command the answer proposed, read back from its checkpoint; undefined when it proposed none. */
  commandProposal(
    participant: ConversationParticipant,
    fiber: TurnFiber,
  ): Promise<StoredCommandProposal | undefined>;
  /**
   * Decides the command while holding the turn against cancel, then records its outcome on the run
   * and checkpoints `committing`, in one transaction. Undefined, with `decide` never called, when
   * the turn was cancelled or claimed by a newer holder first.
   */
  recordCommand(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    decide: () => Promise<TurnCommandRecord>,
  ): Promise<TurnFiber | undefined>;
  stopResearch?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    code: string,
    text: string,
  ): Promise<TurnFiber | undefined>;
  researchState?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
  ): Promise<TurnResearchState>;
  /**
   * Asks the space's budgets before a model call or tool call of the turn, reserving the call when
   * they admit it (`docs/protocols/usage.md`, "Admission before spend").
   */
  admitUsage?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    category: "model_call" | "tool_call",
    resource?: string,
    source?: TurnUsageAdmissionSource,
    previewProviderWithheld?: boolean,
  ): Promise<UsageAdmissionGrant>;
  /** Reserve and admit the running attempt opened by the claim, before any tool results. */
  readyModelStep?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    limits: TurnModelStepLimits,
    previewProviderWithheld: boolean,
    promptEpoch: string,
  ): Promise<Exclude<TurnModelStepReservation, "reserved"> | "outdated" | UsageAdmissionGrant>;
  reserveModelStep?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    limits: TurnModelStepLimits,
  ): Promise<TurnModelStepReservation>;
  /**
   * Reserves a fallback route's worst case for the model step in flight against what is left of
   * the turn's cost cap, without counting another step (issue 349).
   */
  reserveModelRoute?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    limits: Omit<TurnModelStepLimits, "maxModelSteps">,
  ): Promise<Exclude<TurnModelStepReservation, "model_steps_exhausted">>;
  waitForTool?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    call: Pick<TurnToolCall, "callId" | "effectId" | "capability">,
  ): Promise<TurnFiber | undefined>;
  waitForApproval?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
  ): Promise<TurnFiber | undefined>;
  resumeAfterApproval?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
  ): Promise<TurnFiber | undefined>;
  completeTool?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    result: TurnToolCall & { readonly status: Exclude<TurnToolCall["status"], "waiting"> },
  ): Promise<TurnFiber | undefined>;
  resumeAfterTool?(
    participant: ConversationParticipant,
    fiber: TurnFiber,
  ): Promise<TurnFiber | undefined>;
  /**
   * Commits the message, the reply and the turn with the completed proposal, in one transaction.
   * `capabilities` are the capabilities the actor holds this turn (granted, not revoked): a skill
   * the reply proposes may list only those (issue 500). Omitted, it may list none.
   */
  commitTurn(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    capabilities?: readonly string[],
  ): Promise<TurnFiber | undefined>;
  /** Fails the turn and its run with the refusal code. */
  failTurn(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    outcomeCode?: string,
  ): Promise<TurnFiber | undefined>;
  /**
   * Closes the attempt's run `abandoned` with `attempt_failed` after an unexpected error, leaving
   * the turn open: its next claim resumes it under a new run.
   */
  abandonAttempt(participant: ConversationParticipant, fiber: TurnFiber): Promise<void>;
  /** The committed receipt of a completed turn. */
  turnReceipt(participant: ConversationParticipant, fiber: TurnFiber): Promise<TalkReceipt>;
  turnStatus(participant: ConversationParticipant, request: TurnRequest): Promise<TurnStatus>;
  /** Cancels a turn that has not started committing; otherwise answers its status unchanged. */
  cancelTurn(participant: ConversationParticipant, request: TurnRequest): Promise<TurnStatus>;
  /** The participant's open turns addressed to the actor, oldest first. */
  openTurns(
    participant: ConversationParticipant,
    scope: BrowserScope,
    actorId: string,
  ): Promise<readonly TurnFiber[]>;
}

/** A turn's model input, read from its checkpoint. */
export interface TurnInput {
  readonly session: ConversationSession;
  readonly caretakerMessages: number;
  readonly calls?: readonly TurnToolCall[];
  readonly input: string;
  /** The assembled prompt stored with the turn's run (`renderPrompt`). */
  readonly prompt: string;
  /** What the character last said about the world in this session, with its sources; none at first. */
  readonly said: readonly ReplySource[];
}

export interface GuestModelContext {
  readonly configurations: readonly ActivationConfiguration[];
  readonly results: readonly {
    readonly capability: string;
    readonly status: string;
    readonly code: string | null;
    readonly result: unknown;
  }[];
}

/** Only the original owner of a fresh guest lease may prepare its first dispatch. */
export interface GuestTurnPreparation {
  referral(message: string): Promise<ConversationReferral | null>;
  price?(
    input: TurnInput,
    context: GuestModelContext,
  ): Promise<
    | (TurnModelStepLimits & {
        readonly withheld: boolean;
        readonly call?: {
          readonly callId: string;
          readonly traceId: string;
          readonly commandId?: string;
        };
      })
    | undefined
  >;
}

/** Owner-local state returned by the lease update, separate from model-visible input. */
export interface ClaimedTurnCheckpoint {
  readonly boundStep?: {
    readonly step: number;
    readonly partition_id: string;
    readonly input_privacy_class: "conversation" | "private_cognition";
  };
  readonly spending?: Exclude<TurnModelStepReservation, "reserved"> | UsageAdmissionGrant;
  readonly promptEpoch: string;
  /** Undefined while undecided, null for a decision against referral. */
  readonly referral: ConversationReferral | null | undefined;
}

export type ReceiveClaimedTurn = (
  input: ClaimedTurnInput,
  initialModelAttempt?: boolean,
  checkpoint?: ClaimedTurnCheckpoint,
) => void;

/** A failed post-commit read travels with the claim so the owner can close its run. */
export type ClaimedTurnInput = TurnInput | { readonly error: unknown };

/** Explicit scripted input and model identity for paired branch runs. */
export const PAIRED_FIXTURE_MODEL = "scripted.paired-greeting-v1";
export const PAIRED_FIXTURE_INPUT = "Hello";
/** The paired runner sets the origin after verifying both private sessions. */
export type OwnerTalkRequest = TalkRequest & {
  readonly previewFixtureRunKey?: string;
  readonly guestThread?: OpenConversation;
  /** Owner-local reference to the material used to seal this thread's inputs. */
  readonly loadedTalk?: LoadedTalk;
};
/** A turn fiber's durable checkpoint (migration 0038). */
export interface TurnFiber {
  readonly previewFixtureRunKey?: string;
  readonly scope: BrowserScope;
  readonly sessionId: string;
  readonly messageId: string;
  readonly actorId: string;
  readonly principalId: string;
  readonly personaId: WorldPersonaId;
  readonly phase: TurnPhase;
  readonly attempt: number;
  readonly leaseEpoch: number;
  readonly runId: string | null;
  readonly inputArtifactId: string;
  readonly replyArtifactId: string | null;
  /** The model's checkpointed document proposal (a `private_cognition` artifact), if it made one. */
  readonly proposalArtifactId: string | null;
  /** The session's message count the turn read, once its context is assembled. */
  readonly inputRevision: number | null;
  readonly outcomeCode: string | null;
}

export type TurnAcceptance =
  | { readonly receipt: TalkReceipt; readonly fiber?: undefined }
  | { readonly fiber: TurnFiber; readonly receipt?: undefined };

export type ConversationRefusalCode =
  /** Canonical explanations are available only through the Why operation. */
  | "canonical_talk_use_why"
  | "channel_identity_unverified"
  | "channel_thread_reused"
  | "reply_not_found"
  | "conversation_not_found"
  | "conversation_not_active"
  | "conversation_full"
  | "conversation_limit_reached"
  | "message_id_reused"
  | "conversation_busy"
  | "turn_not_found"
  | "turn_cancelled"
  /** An operator muted the actor or this conversation: no turn starts (issue 374, G8). */
  | "conversation_muted"
  /** The world's mode is `read_only` or `paused`: no turn starts (issue 329, 0085). */
  | "world_mode_refused"
  | "branch_stopped"
  /** The operator suspended the principal in this world: no turn starts (issue 270). */
  | "principal_suspended"
  /** The principal is rate limited in this world and reached its turns this hour (issue 270). */
  | "principal_rate_limited"
  /** The operator warned the principal: the first turn after the warning is refused (issue 270). */
  | "principal_warned"
  /** The offer was not shown in this session, or was withdrawn since (issue 329, 0086). */
  | "offer_not_available";

/** A refused conversation call; nothing was changed. */
export class ConversationRefusedError extends Error {
  constructor(readonly code: ConversationRefusalCode) {
    super(`conversation refused: ${code}`);
    this.name = "ConversationRefusedError";
  }
}

/** The guest thread changed before acceptance. Nothing was published under the proposed ID. */
export class StaleTalkThreadError extends ConversationRefusedError {
  constructor() {
    super("channel_thread_reused");
  }
}
