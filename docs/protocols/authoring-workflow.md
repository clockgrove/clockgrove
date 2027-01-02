# Authoring workflow transition semantics

`packages/application/src/authoring-workflow.ts` defines the provider-neutral transition
reducer. The reducer is composed with PostgreSQL storage and the local runtime native effect owner
in `apps/runtime/src/authoring-workflow-effects.ts`. The local driver advances runnable steps
until a durable human wait or terminal result. Hosted previews use the same native owner.

A requested value starts at revision zero. Each accepted event returns a new immutable snapshot
and one transition record containing source, destination, revision, supplied wall time, effective
event and cumulative evidence. Refusals leave the prior snapshot untouched. The API consumes trusted domain snapshots and wall times. A stored-input decoder must validate
state evidence, nonnegative times and wait deadlines before calling it. The caller must
persist the transition with revision fencing; returned values alone establish no durable fact.

| State | Event | Next state |
| --- | --- | --- |
| `requested` | `start` (hand-authored or compiler) | `compiling` |
| `compiling` | `compiled` | `clarification_wait` if answers needed; otherwise `validating` |
| `clarification_wait` | authorized `answers` | `validating` |
| `validating` | `validated` | `preview_creating` |
| `preview_creating` | `preview_created` | `preview_applying` |
| `preview_applying` | `preview_applied` | `preview_ready` |
| `preview_ready` | `comparison_ready` | `review_wait` |
| `review_wait` | authorized `review` | `rebasing` on acceptance; `rejected` otherwise |
| `rebasing` | `rebased` | `promotion_wait` for an explicitly ready preparation; `conflicted` for an irreconcilable result |
| `promotion_wait` | authorized `confirmation` | `promoting` |
| `promoting` | `promoted` | `completed` |

Hand-authored compilation records the supplied changeset hash. Compiler requests invoke the configured structured gateway in `compiling`; the compiler returns an untrusted proposal and validator plan. Evidence
retains separate answer, review and confirmation decision IDs, the branch ID and manifest hash, comparison hash, rebased hash and conflicts, and ordered
preview and promotion receipt IDs. Human-event authority decisions are referenced by ID; the
transition history must retain each record even when the current snapshot has a later decision.

Answerable rebase conflicts remain evidence in `promotion_wait`; conflict count alone does not
choose the terminal outcome. The authoritative preparation supplies an explicit ready or
irreconcilable result.

Each human wait has a deadline seven days after entry (owner decision, issue #535). Before it,
only the matching decision resumes progress. At or after it, the next event settles `expired`
with effective event `expire`, including when a late answer arrives. Early expiry and backwards
wall time are refused. The transaction owner is responsible for authorization and expiry wakeup.

`reject` is allowed in `compiling` and `validating`; `fail` and `cancel` are allowed in every
non-terminal state except that `promoting` requires reconciliation. A cancellation there needs
an explicit outcome established under serialization with the promotion transaction: committed
receipts produce `completed`; a proven untouched live timeline produces `cancelled`. A failure there likewise requires reconciled committed receipts (`completed`) or a proven
untouched outcome (`failed`); a failure without reconciliation is refused, since it may hide
a committed promotion whose response was lost. These internal outcomes are not accepted directly from an unauthenticated client.
Required archival and cleanup must finish before the persistence owner acknowledges terminal
settlement. Terminal states (`completed`, `rejected`, `cancelled`, `failed`, `expired`,
`conflicted`) refuse every subsequent event.

The native runtime also exposes a bounded `AuthoringWorkflow.resume` coordinator. It acquires
`withWorkflowLock` before reading events or executing one step, and releases it before returning
at a human wait. Reconstructing the store resumes the same persisted revision. Effects receive
`run:revision:state` identities; their owner must recover already committed receipts before
retrying. An absent effect owner refuses execution and leaves the revision untouched.

The native owner composes validation, timeline forks, branch changeset application, physical
comparison, promotion preparation and atomic promotion. Fork and promotion use the durable
step identity. Apply preserves the submitted changeset identity and records its exact native
command receipts in the step transition. Terminal cleanup precedes the terminal transition.
Cancellation during promotion reconciles the committed receipt before choosing completed or
cancelled. Native PostgreSQL journeys restart workerd at every non-terminal state and inject
lost acknowledgements after real effects commit.

Authorized human admission can retain an optional JSON-object payload alongside the reducer event.
The immutable event row, decision and command receipt bind the exact payload bytes to the event identity.
Changing the payload on a retry is refused. Payloads remain readable by decision ID after consumption
through the same tenant/world authorization as their workflow. They are evidence, not permission:
native owners must validate operation-specific answers and confirmation against the current
promotion plan before executing effects.

Full hand-authored requests use the existing canonical-node codec, selected by an immutable
nullable storage marker, so bigint values survive reconstruction. Earlier JSON rows remain
readable. Human payloads remain JSON objects; canonical receipt encoding represents scalar
leaves as JSON text to preserve finite fractions and distinguish numbers from strings.

## Offline compiler route

For offline fixtures, pass a registry of `{ [routeId]: { [exactFinalUserMessage]: pinnedJsonText } }`
as the second argument to `ScriptedDecider` and register it under `adapters.scripted`.
The constructor copies the registry, and a match can be replayed. Without a schema or an exact
match on the route and final user message, the adapter returns `unavailable` at zero cost.

The gateway checks pinned JSON against the caller's schema. Malformed output returns
`invalid_output`. Normal accounting retains attribution and prompt and output hashes.
Successful fixtures report zero tokens and zero cost. Inspect their calls through `modelCalls`
and decision calls through `calls`. The domain validator still governs changeset admission
and preview.

## Compiler service

`compileAuthoringRequest` in `apps/runtime/src/authoring-compiler.ts` is the compilation
service prerequisite. It requires the scoped world-author grant, retrieves installed
authoring declarations and physical state, and excludes cognition from its prompt.
It calls the structured model gateway with a strict `{changeset}` envelope whose value is the
canonical-node transport as JSON text (preserving bigint revisions and quantities).
The v1 domain validator remains authoritative for decoded fields, references and rule cycles.
A `proposed` result contains the validator plan, including refusals and clarification questions;
it does not imply validity or permission to preview. Schema refusal permits one retry, as
decided in issue #536. Other model failures return immediately.

The service returns compiler version, run identity, context hashes and complete gateway
call records (including prompt hashes and costs). It stores nothing and creates no branch.
`admitCompilerAuthoringWorkflow` admits text with the authenticated creator and scope.
The native owner resolves current membership before compilation and each later effect.
The existing workflow step writer atomically retains the compiler result on its immutable
`compiled` or `reject` transition: canonical-node proposal and validator plan, compiler
version, run identity, citations and every gateway call including prompt hash and cost.
No compiler-specific table or actor run is created. Actor run recording requires an actor
and conversation session; authoring instead uses its existing application run and transition
identity. A retry before the transition commits reuses `run:revision:compiling` as its
compiler run identity. Only the workflow stores the returned result.

Unanswered questions enter `clarification_wait` with no branch. Authorized answers supply
a complete revised changeset in the existing event payload's `changeset` canonical-node
field, with its hash in the answer event. Validation independently checks that hash and
all domain rules before preview. The recorded proposal remains unchanged. Refusals retain
the validator result and return `rejected`; malformed structured output retains both calls
when the allowed schema retry was used. Later validation and application recover the stored
proposal, rather than calling the model again.

## Compiler evaluation

`pnpm eval:authoring` runs the frozen compiler requests and the native hand-authored preview path with model routes disabled. The approved 2026-12-07 rubric requires identical physical preview effects for valid requests, exact den and pond-location questions, zero unsupported assumptions, and validator refusal before preview for malformed, unknown-reference and cyclic-rule proposals. `pnpm test:authoring` includes both journeys. The report records compiler and hand-authored model cost in microusd; scripted calls cost zero and hand editing makes no model calls. Human labor is outside this cost measure. Native fixtures bind world IDs and revision heads at runtime; operation quantities, geometry, questions and request text stay pinned.

## Client workflow read

`POST /v1/runtime/authoring-workflow` accepts `{ version: 1, tenantId, worldId, timelineId, spaceId, applicationRunId }` and requires the existing `runtime:world-author` grant in that scope. The response carries version and the same scope plus `snapshot`: applicationRunId, state, revision, enteredAt, optional waitExpiresAt and all retained evidence. Integers are decimal strings on the wire. The client SDK exports the request, view and snapshot decoders.

This read does not resume or mutate workflows. It uses the caller's PostgreSQL authorization context and refuses a run belonging to another tenant, world or timeline, including when the author holds access to both scopes. Missing or inaccessible runs answer the same authorization refusal. Compiler requests and pending human-event payloads are not returned. The plain-text `tasks <applicationRunId>` command prints the complete decoded view; JSON-string arguments retain opaque run IDs losslessly.


## Public hand-authored preview

`POST /v1/runtime/authoring-workflow/start` accepts the workflow read envelope plus
`changeset`, encoded with the existing canonical-node format. The SDK exposes
`WorldClient.startAuthoringWorkflow`. The authenticated caller needs scoped
`runtime:world-author`; the changeset must name that principal as its hand author.
The server supplies time and storage authority, validates against current installed
resources and heads, then runs the existing native owner to `preview_ready` after
committed branch application. The live timeline is unchanged. The response is the
existing workflow view, including committed preview receipt IDs. Before registration,
the run ID must yield a valid fork identity with room for a PostgreSQL bigint revision;
invalid identities are refused. Opaque workflow read IDs remain unrestricted.

This operation stops before comparison, which retains its separate inspection
requirements. It accepts no authority decision, human event, compiler input or
caller-selected stop state. Retry with the same scope, author, run ID and changeset
bytes returns the retained preview. Reusing a run with another author, scope or
changeset is refused. The existing workflow read remains read-only; native review
and promotion behavior is unchanged.

For a durable preview, send `x-clockgrove-authoring: start` on the same authenticated
request. The provider forks once and waits up to seven days at `preview_applying`
(revision 4). This pins the branch before a deployment can advance live heads.
The same author sends identical input with `x-clockgrove-authoring: resume` to
release the branch application. Resume never creates an instance. The delivery
mode is part of the stored request, so a synchronous retry cannot bypass the wait.
Both calls return the current snapshot and `x-clockgrove-authoring-status` from
the provider. Retry start until the branch exists and the provider reports
`waiting` or `running`. Retry resume until `complete` and `preview_ready`
(revision 5). After verifying the preview scene, qualification sends the identical
request as the same author with `x-clockgrove-authoring: archive`. This archives
only the admitted durable run’s ready branch, returns status `archived` and
preserves the revision and receipts. If the wait
times out or receives a mismatched run, the provider archives the unapplied fork
and records `failed` under the workflow lock. Neither path grants promotion authority.

As with existing branch authoring, the cut needs a resumable physical snapshot.
A newly seeded scripted showcase records its physical head on the first normal
physical command. The product journey influences live weather through the public
command path, then calls the ready line’s local clock advance with `throughMs`
set to the current simulation time. That existing operation waits for the rule
pass before returning. The journey takes its authoring cut afterward; it does
not bypass snapshot, rule baseline or journal integrity checks.
