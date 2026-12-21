# Model-scored salience

Whether a perception becomes an episode is first decided by the table `SALIENCE_POLICY`
([formation](../../../docs/protocols/cognitive-events.md#formation-and-the-salience-policy)). The
decision model scores the perceptions the table left unremembered, such as a witnessed death or a
stranger taking a friend's food. Code: `MODEL_SALIENCE_POLICY`, `salienceScoringCandidate` and
`formEpisode(perception, scored)` in `packages/kernel/src/cognition/episodes.ts`;
`packages/application/src/salience-scoring.ts`; `apps/runtime/src/salience-scoring.ts`.

## Candidates

A perception is scored when its detail is not `none`, it is not testimony (`social.told`,
`social.taught`, `social.demonstrated`, `guide.read`) and the table scores it below its threshold.
Detail `none` forms nothing and calls nothing. Directly given testimony always reaches the table
threshold, so it forms its episode at commit with no call. An episode the table formed is never
rescored.

## The call

After a live perception commit, the native owner calls decision point `episode-salience` through the
shadow decider. It is shown the event type, actor, target, detail level, the perceiver's role
(`participant` or `witness`), its current relationships to the participants and its personality. It
answers one of `score:0` … `score:10` or `cant_tell`, with a confidence.

`SALIENCE_SCORING_CONFIG` enables it, with the JSON fields of `BELIEF_CHECK_SHADOW_CONFIG`
([belief checks](../../../docs/protocols/decision-shadow.md#belief-checks)): `policyVersion`,
`modelAlias`, `model`, `confidenceThreshold` (basis points), `maxCalls`, `maxBatchMicrousd` and
`maxCostMicrousd`. It never runs on a branch or preview: the owner schedules no pass there and the
receipts query admits only a `live` timeline. No transaction is held while awaiting the model.
Request evidence and accounting are stored as for belief checks, under feature `salience-scoring`.

## The episode

A `picked` answer (confidence at or above the point's threshold) scoring at least 4 forms a
`direct` episode under `clockgrove-salience-model@1` (scores 0–10, threshold 4), recording the
score, the threshold and the perceiver's role as its reason. It is offered through
`PostgreSqlPerceptionStore.proposeEpisode`. With no configuration, a spent budget, a failed call,
`cant_tell` or low confidence nothing is offered, and the table's answer stands under
`clockgrove-salience@2`.

The validator accepts the recorded score for `clockgrove-salience-model@1` instead of recomputing
it, when the cited perception is a candidate, the score is an integer from 4 to 10, the threshold is
4 and the reason is the perception's role. `rebuildActorCognition` takes the actor's recorded scores
(`recordedSalienceScores`) and re-forms those episodes with no model call (`replayScoredEpisodes`).
