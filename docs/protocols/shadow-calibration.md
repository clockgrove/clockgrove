# Shadow calibration

The [decision shadow](decision-shadow.md#calibrated-cuts)'s confidence cuts are set from logged shadow
data on the engine fixtures, never a particular game (issue 732).

| Cut | Owner | Chosen |
| --- | --- | --- |
| Wake triage `confidenceThreshold` | `apps/runtime/src/wake-triage.ts`, `scripts/wake-triage-eval.session.mjs` | 6500 bp (unchanged) |
| Moderation shadow `confidenceThreshold` | `apps/runtime/src/moderation-shadow.ts`, `scripts/moderation-eval.session.mjs` | 6500 bp (unchanged) |
| Utility decision points `confidenceThreshold` | `UTILITY_CONFIDENCE_THRESHOLD`, `scripts/decision-shadow-runner.mjs` | 5500 bp (was 0) |

A pack that declares its own decision points keeps its own `confidenceThreshold`
([domain contract](../../packages/domain/docs/utility.md#decision-points)); 5500 is the operator
fallback point's and the recommended value.

## Model selection on 2026-12-16

The wake-triage default and the moderation shadow operator example use
`perplexity/pplx-decider-v1.3` based on the `shadow-calibration-live` artifact from
model-live run 49684404797 (commit `df52303a216986db7a3b75c7a5dec502970adc8c`).
Neither workload had failed calls.

- Wake triage agreed on 40 of 40 cases. Coverage at 6500 bp was 0.975 and p95 latency was 287 ms.
- Moderation shadow agreed on 238 of 253 cases. At 6500 bp, agreement was 0.954 and coverage
  was 0.937. The p95 latency was 243 ms.

Both thresholds stay at 6500 bp because the calibrator rated a change `change-not-backed`
or kept the current cut. Utility decision points stay on `perplexity/pplx-decider-v1.2` at 5500 bp.

## Data

[`shadow-calibration-data.json`](shadow-calibration-data.json): the `--live` output of the
`shadow-calibration` task of `model-live.yml` (PR 1281) at `b419323244c490eefd75d8e1e04e2bd09716e3cf`, model
`perplexity/pplx-decider-v1.2`, all at threshold 0. 319 records: wake triage 40
(`WAKE_TRIAGE_CASES`), moderation shadow 253 (`MODERATION_CATEGORY_CASES`), utility 26 (seven days of
`worlds/fixture/reference` and its three labelled reference cases); 317 `picked`, 2 `cant-tell`;
spend 4,539 micro-USD. SHA-256 of the file: `dec8369f683f0e15f18743a313e6df3c8e63a6d9a613743f7cccee818eb26a70`.

## Method

`shadowCalibration` (`packages/application/src/shadow-calibration.ts`) re-derives each record's status
at each candidate cut (5000 to 9500 bp, step 500) and reports statuses, answered records, agreement
with the label (wake triage, moderation) or the utility choice and reference picks (utility), latency
and known cost.

- The recommended cut is the lowest candidate with at least 5 answered records whose agreement is
  within 2 points of the best.
- It replaces the current cut only when at least 5 answered records change status between the two.
  Low-confidence, `cant-tell`, failed, over-budget and skipped records count by status, never as
  evidence, so no single record sets a cut.
- Outcomes are counted per signature. Every signature seen at least twice is listed with its statuses
  and labels at every cut, whatever its label; `Recurring below cut` counts those with a record under the
  cut, so no cut hides one.

## Results

Agreement is over answered records; latency is of answered records; cost is known micro-USD per
answered record.

### Wake triage

Best agreement is 100% from 6000; 6000 flips no answered record against 6500, so 6500 stands
(`change-not-backed`). Recurring signatures: 4 (15, 8, 8 and 8 records, one label each).

| Cut | Statuses | Answered | Agreement | p50 / p95 ms | Known µUSD per answered | Recurring below cut |
| --- | --- | --- | --- | --- | --- | --- |
| 5000 | picked 40 | 40 | 39/40 (97.5%) | 244 / 574 | 7.8 | 0 |
| 5500 | picked 40 | 40 | 39/40 (97.5%) | 244 / 574 | 7.8 | 0 |
| 6000 | low-confidence 1, picked 39 | 39 | 39/39 (100.0%) | 246 / 594 | 8.0 | 0 |
| 6500 | low-confidence 1, picked 39 | 39 | 39/39 (100.0%) | 246 / 594 | 8.0 | 0 |
| 7000 | low-confidence 1, picked 39 | 39 | 39/39 (100.0%) | 246 / 594 | 8.0 | 0 |
| 7500 | low-confidence 2, picked 38 | 38 | 38/38 (100.0%) | 244 / 594 | 8.2 | 1 |
| 8000 | low-confidence 7, picked 33 | 33 | 33/33 (100.0%) | 244 / 594 | 9.5 | 1 |
| 8500 | low-confidence 10, picked 30 | 30 | 30/30 (100.0%) | 244 / 594 | 10.4 | 1 |
| 9000 | low-confidence 12, picked 28 | 28 | 28/28 (100.0%) | 249 / 594 | 11.1 | 2 |
| 9500 | low-confidence 19, picked 21 | 21 | 21/21 (100.0%) | 265 / 594 | 14.9 | 2 |

### Moderation shadow

Best agreement is 96.2% at 9500; 6500 (94.7%) is the lowest within 2 points, so 6500 stands
(`measured`). No signature recurs: each message is distinct.

| Cut | Statuses | Answered | Agreement | p50 / p95 ms | Known µUSD per answered | Recurring below cut |
| --- | --- | --- | --- | --- | --- | --- |
| 5000 | cant-tell 2, low-confidence 13, picked 238 | 238 | 222/238 (93.3%) | 259 / 337 | 14.8 | 0 |
| 5500 | cant-tell 2, low-confidence 13, picked 238 | 238 | 222/238 (93.3%) | 259 / 337 | 14.8 | 0 |
| 6000 | cant-tell 2, low-confidence 18, picked 233 | 233 | 219/233 (94.0%) | 260 / 337 | 15.2 | 0 |
| 6500 | cant-tell 2, low-confidence 23, picked 228 | 228 | 216/228 (94.7%) | 259 / 337 | 15.5 | 0 |
| 7000 | cant-tell 2, low-confidence 28, picked 223 | 223 | 212/223 (95.1%) | 259 / 337 | 15.8 | 0 |
| 7500 | cant-tell 2, low-confidence 37, picked 214 | 214 | 204/214 (95.3%) | 259 / 337 | 16.5 | 0 |
| 8000 | cant-tell 2, low-confidence 54, picked 197 | 197 | 187/197 (94.9%) | 258 / 337 | 17.9 | 0 |
| 8500 | cant-tell 2, low-confidence 82, picked 169 | 169 | 162/169 (95.9%) | 258 / 334 | 20.9 | 0 |
| 9000 | cant-tell 2, low-confidence 113, picked 138 | 138 | 132/138 (95.7%) | 257 / 324 | 25.6 | 0 |
| 9500 | cant-tell 2, low-confidence 146, picked 105 | 105 | 101/105 (96.2%) | 257 / 324 | 33.6 | 0 |

### Utility decision points

Every candidate from 5500 agrees 100% (5000: 94.1%); 5500 is the lowest, and 12 answered records
change status against 0, so 5500 is chosen (`measured`). Recurring signatures: 5 (4, 2, 2, 2 and 2
records, one label each).

| Cut | Statuses | Answered | Agreement | p50 / p95 ms | Known µUSD per answered | Recurring below cut |
| --- | --- | --- | --- | --- | --- | --- |
| 5000 | low-confidence 9, picked 17 | 17 | 16/17 (94.1%) | 279 / 369 | 40.9 | 3 |
| 5500 | low-confidence 12, picked 14 | 14 | 14/14 (100.0%) | 277 / 369 | 49.6 | 3 |
| 6000 | low-confidence 15, picked 11 | 11 | 11/11 (100.0%) | 289 / 369 | 63.2 | 3 |
| 6500 | low-confidence 18, picked 8 | 8 | 8/8 (100.0%) | 289 / 369 | 86.9 | 3 |
| 7000 | low-confidence 21, picked 5 | 5 | 5/5 (100.0%) | 289 / 369 | 139.0 | 5 |
| 7500 | low-confidence 24, picked 2 | 2 | 2/2 (100.0%) | 263 / 289 | 347.5 | 5 |
| 8000 | low-confidence 24, picked 2 | 2 | 2/2 (100.0%) | 263 / 289 | 347.5 | 5 |
| 8500 | low-confidence 25, picked 1 | 1 | 1/1 (100.0%) | 263 / 263 | 695.0 | 5 |
| 9000 | low-confidence 25, picked 1 | 1 | 1/1 (100.0%) | 263 / 263 | 695.0 | 5 |
| 9500 | low-confidence 25, picked 1 | 1 | 1/1 (100.0%) | 263 / 263 | 695.0 | 5 |

## Re-run

Offline, from the committed data (no model calls):

```sh
node scripts/shadow-calibration.mjs --input docs/protocols/shadow-calibration-data.json \
  --output "$TMPDIR/shadow-calibration.json"
```

To collect anew, run the `shadow-calibration` task of `model-live.yml` (PR 1281) at a named commit; it runs
`node scripts/shadow-calibration.mjs --live` with the repository's gateway key. Flags:
`--candidate-cuts`, `--min-evidence`, `--tolerance`, `--max-usd`; `SHADOW_CALIBRATION_MODELS` names one
to three models. Commit the new output here, set the cuts from it and update this page.
