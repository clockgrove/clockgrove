# Incremental execution foundation

The simulator's internal `src/scenario/engine.ts` exports `createPlanExecution(context, name,
planPath, preparedSteps?)`. It retains the same physical state, schedules, named random streams,
rule cooldowns and deduplication, and cognitive histories that `executePlan` uses. Call
`await execution.step(decodedStep)` once per decoded scenario step, then `await execution.finish()`
to obtain the canonical run record. `executePlan` uses this session without changing its result.

The session has one writer: overlapping `step` or `finish` calls reject immediately without queuing.
Finishing or an execution failure is terminal; start a new session to run another plan. Step keys
must be unique, and a session accepts at most `SCENARIO_LIMITS.steps` steps. It retains the existing
scenario recordings until completion, so it is not an unbounded interactive host. A step failure
does not promise rollback. A rejected overlapping call leaves the active call running.

Memory questions must be supplied in `preparedSteps` before earlier evidence is processed; the
batch wrapper supplies the entire plan. The context and steps are internal, already validated
simulator structures. This module export is groundwork for an in-page host, not yet a public
package entry or a scene transport.

