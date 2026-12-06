# Rules on a live world

A pack's rules ([domain rules](../../packages/domain/docs/rules.md), evaluated by the kernel's
`evaluateRules`, [kernel rules](../../packages/kernel/docs/rules.md)) react to a live world's
committed transitions on the native owner and PostgreSQL (issue 526). Each firing is recorded once,
before its command is submitted, and its command commits as a fresh, attributed world command.

## The post-commit rule pass

After a world command commits, the space's owner schedules a rule pass beside the perception pass
(`scheduleRulePass`, `apps/runtime/src/cloudflare-adapters.ts`; `recordCommittedRuleFirings`,
`apps/runtime/src/rule-firings.ts`). The command never waits for it. Passes run one at a time per
owner, as the world's system principal `system:world:<world>`.

A pass:

1. Resumes the partition's pending firings, oldest first, at most 64. A firing whose command has a
   terminal receipt is settled from it. Any other is submitted again, under the same request ID.
   A full page schedules another pass before the next transition is evaluated.
2. Reads the partition's rule pass cursor and the next committed command after it, one command per
   pass. The command's transition runs from the state replayed to the cursor to that state with the
   command's kernel events applied.
3. Evaluates the installed pack's rules over the transition, with the cooldowns the previous pass
   carried and the transition's depth. A rule command runs at its firing's depth. A same-time
   advance inherits the deepest committed firing at that time, since a rule can make work due
   immediately. Time advancing or an independent command starting a new cause clears this depth.
4. In one transaction, records each firing and moves the cursor past the command, carrying the new
   cooldowns and any unfinished group. A pass writes only if the cursor's sequence and carry still
   match what it read.
5. Submits each emitting firing's command in evaluation order, and settles the firing from the
   outcome.

A pass that moved the cursor short of the delivered command's events runs again at once. A pass that
fails or exceeds its 30 s deadline logs `rule_pass_failed`. Its cursor and pending firings stay, and
the next pass picks them up. A world without rules moves the cursor and records nothing.

When a simulation chunk stops midway through a group, the kernel holds its last time's event and
schedule triggers. The cursor stores the group and its next continuation receipt. The following
chunk resumes the group, so the rule's fan-out limit covers all triggers at that time. A chunk
without events can finish a held group. Event firings still cite the command that committed the
trigger event.

The pass follows `recordCommittedPerceptions` (`apps/runtime/src/perceptions.ts`). Its budget is the
perception pass's: one pass per committed command, each with that deadline.

## Firings

`clockgrove.rule_firings` holds one row per firing ID (`ruleFiringId`, kernel rules). A firing is
recorded as one of two kinds:

- **Emitting:** recorded `pending` with its command's request ID. It settles once, to `committed` or
  to `refused` with the refusal's code, from that command's receipt.
- **Suppressed:** recorded settled, with no command. The reason is `depth`, `fanout` or `cooldown`,
  for the trace outcomes `depth-exceeded`, `fanout-exceeded` and `cooldown`. A `condition-false` or
  `binding-failed` trace entry records nothing.

A row has the rule's ID and version, the trigger command (the committed command whose transition
fired the rule), the firing time and depth (the transition's depth plus one), and the trigger
(`{kind, key, firedAt}`). It also has the evidence (`{firingKey, outcome, eventIds, ordinal}`) and the
intent (`{intentKey, commandType, commandVersion, command}`, with the command payload as a canonical
node for an emitting firing).

Only the world's system principal writes a firing, citing its trigger's committed receipt in the
same world and timeline. Settling cites the firing's own command's terminal receipt. The database
attack suite (`tests/database/authorization.sql`) proves both. `clockgrove.rule_pass_cursors` holds
one row per world partition. Only that principal moves it, and only forward.

## Rule commands

A firing's command is a trusted world command, `trusted:rule:<digest>`, where `<digest>` is the
firing ID's SHA-256. Every byte derives from the firing:

- The type and payload are the intent's (`ruleCommandPayload`).
- The attribution is `clockgrove:rule`, with the trigger command as immediate cause.
- No expected revision: it runs at the partition's state when submitted.

A retry sends the same bytes and finds the first attempt's receipt. A delivery of the same committed
transition twice, or an owner lost after a firing's command committed and before the firing settled,
ends with one firing row and one committed command.

The command takes the ordinary command path through the owner's lane (`submitRule`,
`apps/runtime/src/world-commands.ts`). The kernel validates it and refuses it exactly as anyone's. Its
events carry the firing's `ruleFiringId`. Rules never call a model.

## Loops and the host switch

Rule chains stop at each rule's `maxDepth`. The firing at the bound is recorded `suppressed` with
reason `depth`. In the fixture pack, `beacon.rain-rise` and `beacon.rain-fall` trigger each other:
four commands commit at depths 1 to 4, and both rules are suppressed at depth 5.

The runtime binding `RULE_EXECUTION` (`on` or `off`, unset `on`) turns the pass on or off on the host.
With `off` no pass runs. Any other value
fails each commit's pass scheduling. The native test harness sets it `off` unless a test sets
`NATIVE_RULE_EXECUTION=on`.

## Not yet

- Native parity with the engine's rule scenarios.
- Per-rule and per-world kill switches, and host-disabled firings recorded `suppressed:
  host-disabled`.
- The firing inspector read.

Later parts of issue 526 add each of these.
