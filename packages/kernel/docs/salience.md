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
Detail `none` forms nothing and calls nothing. Testimony perceived at any other detail forms its
episode at commit with no call, under `clockgrove-testimony-salience@1` scoring 4 when the table
scores it lower.

The rule: deterministic code may say yes, never a final no. A perception the table remembers at commit
is a yes and is never rescored; the model decides only the ones the table would drop.

## The call

After a live perception commit, the native owner calls decision point `episode-salience` through the
shadow decider and the world's chosen gateway (`MODEL_GATEWAY`). It is shown the event type, actor, target, detail level, the perceiver's role
(`participant` or `witness`), its latest edges of each type to the participants (read by
relationship ID) and its personality. It
answers one of `score:0` … `score:10` or `cant_tell`, with a confidence.

`SALIENCE_SCORING_CONFIG` enables it, with the JSON fields of `BELIEF_CHECK_SHADOW_CONFIG`
([belief checks](../../../docs/protocols/decision-shadow.md#belief-checks)). It never runs on a branch or preview: the owner schedules no pass there and the
receipts query admits only a `live` timeline. No transaction is held while awaiting the model.
Calls follow belief-check accounting (`salience-scoring`). For each scored candidate without an
episode, a durable private cognition artifact records the perception, request IDs and outcome,
including `over-budget` with detail `calls` when the call limit prevents a request.

## The episode

A confident answer scoring at least 4 forms a `direct` episode under `clockgrove-salience-model@1`
(scores 0–10, threshold 4), recording the score, threshold, the perceiver's role as its reason and
the answering model as `modelVersion`, offered through `proposeEpisode`. With no configuration, a
spent budget, a failed call, `cant_tell` or low confidence nothing is offered, and the table's
answer stands under `clockgrove-salience@2`.

The validator accepts the recorded score instead of recomputing it when the cited perception is a candidate, the score is an integer from 4 to 10, the threshold is
4, the reason is the perception's role and `modelVersion` is not `none`. `rebuildActorCognition`
takes the actor's recorded scores and positions (`recordedSalienceScores`) and re-forms those
episodes with no model call, each where it was stored (`placeScoredEpisodes`).
