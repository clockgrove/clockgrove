# Issue 485: belief golden review

I reviewed the conformance-generated bundles with the [golden review workflow](../packages/simulator/docs/conformance.md#golden-review-workflow) (`pnpm run goldens:regenerate`, which rewrote 15 goldens).

**The change.** The scenario runner now settles cognition after each kernel call ([scenarios](../packages/simulator/docs/scenarios.md#cognition)). For a pack whose perception policy declares cognitive actors, it folds each call's events into perceptions, `direct` episodes and belief revisions, using the pack's `clockgrove.belief-policy` ([beliefs](../packages/kernel/docs/beliefs.md)). The actors' `active` and `weakened` beliefs and their episodes become the learned decision input of the next call. Each run records them under `cognition`.

`fixture/reference` (`clockgrove.fixture-hall`) is the only committed pack that declares cognitive actors: `fixture.companion`, `fixture.dependent` and `fixture.keeper`. It now installs `fixture.belief@1` (`policies/belief.json`), whose numbers equal the engine default. The neutral `fixture` pack (`neutral-conformance`) and `playground` (`weathered-rock`) declare none, so their goldens are byte-identical and are not listed.

## Method

I decoded each regenerated golden's canonical form and compared it structurally with its predecessor at `HEAD`. In every golden of `fixture/reference`, the following differ:

- `artifact.contentHash`, `artifact.resourceManifestHash` and `genesis.bundleHash`: the new policy resource is part of the pack;
- `runs[].cognition`: new. It holds the perception and belief policy versions (`fixture.perception@1` and `fixture.belief@1`), `learning: "on"`, and each episode and each belief revision, as `{ call, eventId, payloadHash, ...payload }`;
- the derived `bundleHash`.

Every revision in the 15 goldens part 2 regenerated has status `active`. The only evidence any of these scenarios gives is the keeper or the companion eating from a holder that still holds food afterwards, so no existing scenario weakens or contradicts a belief. Revision 2 and contradiction are pinned by `learned-snack-dish` (part 3).

Two further kinds of change appear only where a learned entry reaches a decision:

- **Learned refs and features, same choice.** The decision's `beliefRefs` and `memoryRefs` gain `learned:` refs, and the candidates' `expectation`, `remembered` and `score` follow from them. A learned memory entry counts as an effective entry for `not-perceived`, as decided, so some `excludedReason: not-perceived` exclusions lift. The selected action and everything downstream are unchanged.
- **A changed choice**, listed below, with everything that follows it: commands' event counts, events, `eventCounts`, rule records, final state and its hash, and replay hashes.

Every assertion still passes, every declared equivalence still holds, and every run's replay still matches. The only scenario documents edited are `walk-crossings`'s four pinned walk event counts.

## Changed decisions

The keeper eats at `fixture.trash-can` at simulation time 8726400000. That is a `resource.consumed` with the keeper as `consumerId`, and the trash can still holds food afterwards. The keeper perceives it as the event's actor, at salience 5 against threshold 4, which forms a `direct` episode. `episodeEvidence` reads the episode as supporting evidence that the trash can relieves hunger. So `reviseBelief` gives revision 1 of `belief:f594a2a4903822776ec763a39403d99bb483bc10c83cf2fc4b5d25136cc01366` (event `belief-revision:5bd3250db63222ac9fc505a09fdc74bb26499db8ad6a49c606d4d77d731b545c`) at the policy's `initialConfidence`, 7500, `active`. The belief and revision IDs are the same in every scenario because they derive from the world, timeline, actor and proposition, which the fixture's genesis fixes. The episode ID differs, because it derives from the meal's event ID.

At the next hungry decision this belief is a learned belief entry on the trash can, valued 7500. The scorer reads it as the trash can's `expectation`, its meaning in `UTILITY_FEATURE_SCALES`. The scorer formula is unchanged.

| Scenario, run | Decision | Episode behind it | Before → after | Why it follows from the policy |
| --- | --- | --- | --- | --- |
| `cedar-growth`, `main` | `decisions[7]`, keeper, t=8766586047 | `episode:e47a6c9524b2bb002d528b4d00274d18da10ef26b0f74b42a841f4327f106713` (call 1) | `seek-food` `fixture.snack-dish` (17727282) → `fixture.trash-can` (35731728) | Before, the trash can had no expectation and scored 13231728. With the belief its `expectation` is 7500, against the snack dish's scripted 1500, at zero travel, so it outscores the snack dish. |
| `rain-shelter-comfort`, `main` | `decisions[7]`, keeper, t=8766586047 | `episode:b3a39c655468c1b6ffb345b2b85812decbba9e9a351e28e4522dbb1a733d3813` (call 3) | snack dish (17727282) → trash can (35731728) | Same decision and same reason as `cedar-growth` `main`: the same seed and hunger, and the same meal before it. |
| `walk-crossings`, `no-walks` | `decisions[7]`, keeper, t=8766586047 | `episode:7b3cc9f15c73fd8c8a3a5e4c25b5a9a021b513da8a6b3547809ea7225ad54b77` (call 23) | snack dish (17727282) → trash can (35731728) | Same as above. |
| `walk-crossings`, `main` | `decisions[10]`, keeper, t=8853001000 | `episode:7b3cc9f15c73fd8c8a3a5e4c25b5a9a021b513da8a6b3547809ea7225ad54b77` (call 23) | snack dish (38863098) → trash can (38863981) | Here the scripted `keeper-snack-belief` already gives the snack dish `expectation` 7500. The learned belief gives the trash can the same 7500, and the trash can is the shorter walk (`travelMs` 21000 against 24818), so it wins by 883. |
| `walk-crossings`, `offline` | `decisions[10]`, keeper, t=8853001000 | `episode:d4e5a9507d01a91356b1ffc73a589e7c6ea7c6839a9ee43fe13ea756f99443aa` (call 0) | snack dish (38863098) → trash can (38863981) | Same as `main`. The meal fell in the first fast-forward call, and the belief settled before the call that decides. |

### Every changed decision

The table above gives the first changed decision of each run. After it, the keeper's selection changes at every later hungry decision of that run, always from `seek-food` `fixture.snack-dish` to `seek-food` `fixture.trash-can`: 23 decisions in `cedar-growth` `main`, 1 in `rain-shelter-comfort` `main`, 23 in each of `walk-crossings` `main` and `offline`, and 4 in `walk-crossings` `no-walks`. No other actor's selection changes. Beyond these, a run's other decision records change only as the "same choice" kind above (learned refs, features and lifted exclusions): 59 in `cedar-growth` `main`, 61 in each of `walk-crossings` `main` and `offline`, and 8 in `no-walks`.

Every changed selection rests on one learned belief, `belief:f594a2a4…` (the keeper's `relieves-hunger` belief about `fixture.trash-can`), at the revision the table gives. The reasons repeat, in three groups:

- **Reinforcement (revisions 2 to 4).** Each change of choice sends the keeper to eat at the trash can, which still holds food afterwards. That meal is a `direct` episode, supporting evidence for the same proposition, so `reviseBelief` adds a revision citing it, at the previous confidence plus the policy's `reinforcement` (1000), status `active`: 7500, 8500, 9500, then 10000, the cap.
- **Held at the cap (revisions 5 and later).** Each later meal at the trash can adds one more supporting revision at 10000. The snack dish's `expectation` is the sum of the keeper's effective scripted entries on it (score.ts): 1500 (`keeper-snack-memory-1`) at the first changed decision, and 7500 from t=8791200000, when `keeper-snack-belief` (3000) and the three 1500 memories are all effective. It never exceeds 7500, so from revision 2 on the trash can's expectation is higher at a shorter walk, and it outscores the snack dish by 3004446 to 7504446. Nothing in these scenarios weakens the belief: no meal empties the trash can.
- **Equal expectation, shorter walk (`walk-crossings` `main` `decisions[10]`, and `offline` `decisions[10]` to `[18]`).** Here the belief is at revision 1 (7500), equal to the snack dish's scripted 7500, and the trash can wins on `travelMs` alone. In `offline`, each fast-forward call holds several meals, and cognition settles only after a call ("Timing"), so its decisions read the revision settled before their call: revision 1 for `decisions[10]` to `[18]` (call 3), and revision 4 for `decisions[24]` onward (call 5).

Each run's full list, with the revision behind each decision and the episode that revision cites (the meal before it, IDs truncated; the golden pins them whole):

#### `cedar-growth` `main`

| Decision | t | Call | Revision | Confidence | Episode the revision cites | Trash can score (expectation, travelMs) | Snack dish score (expectation, travelMs) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `decisions[7]` | 8766586047 | 2 | 1 | 7500 | `episode:e47a6c9524b2…` | 35731728 (7500, 0) | 17727282 (1500, 19207) |
| `decisions[10]` | 8852986047 | 4 | 2 | 8500 | `episode:1be27925a0df…` | 38731728 (8500, 0) | 35727282 (7500, 19207) |
| `decisions[14]` | 8939386047 | 6 | 3 | 9500 | `episode:7fc2e424e90e…` | 41731728 (9500, 0) | 35727282 (7500, 19207) |
| `decisions[18]` | 9025786047 | 8 | 4 | 10000 | `episode:72fcc4ffc8fa…` | 43231728 (10000, 0) | 35727282 (7500, 19207) |
| `decisions[24]` | 9112186047 | 10 | 5 | 10000 | `episode:3e12e66209ab…` | 43231728 (10000, 0) | 35727282 (7500, 19207) |
| `decisions[27]` | 9198586047 | 12 | 6 | 10000 | `episode:6cf734531995…` | 43231728 (10000, 0) | 35727282 (7500, 19207) |
| `decisions[30]` | 9284986047 | 14 | 7 | 10000 | `episode:f817e8d362ae…` | 43231728 (10000, 0) | 35727282 (7500, 19207) |
| `decisions[33]` | 9371386047 | 16 | 8 | 10000 | `episode:c040cabdcae5…` | 43231728 (10000, 0) | 35727282 (7500, 19207) |
| `decisions[36]` | 9457786047 | 18 | 9 | 10000 | `episode:0e20900ff511…` | 43231728 (10000, 0) | 35727282 (7500, 19207) |
| `decisions[39]` | 9544186047 | 20 | 10 | 10000 | `episode:646433a314b9…` | 43231728 (10000, 0) | 35727282 (7500, 19207) |
| `decisions[42]` | 9630586047 | 22 | 11 | 10000 | `episode:9bdb132a3e08…` | 43231728 (10000, 0) | 35727282 (7500, 19207) |
| `decisions[46]` | 9716986047 | 24 | 12 | 10000 | `episode:d5e872968184…` | 43231728 (10000, 0) | 35727282 (7500, 19207) |
| `decisions[50]` | 9803386047 | 26 | 13 | 10000 | `episode:5edf62e07a5d…` | 43231728 (10000, 0) | 35727282 (7500, 19207) |
| `decisions[54]` | 9889786047 | 28 | 14 | 10000 | `episode:6b91ffddace0…` | 43231728 (10000, 0) | 35727282 (7500, 19207) |
| `decisions[58]` | 9976186047 | 30 | 15 | 10000 | `episode:f0b3c669b191…` | 43231728 (10000, 0) | 35727282 (7500, 19207) |
| `decisions[62]` | 10062586047 | 32 | 16 | 10000 | `episode:946ad52b5b3f…` | 43231728 (10000, 0) | 35727282 (7500, 19207) |
| `decisions[66]` | 10148986047 | 34 | 17 | 10000 | `episode:24693971aa92…` | 43231728 (10000, 0) | 35727282 (7500, 19207) |
| `decisions[70]` | 10235386047 | 36 | 18 | 10000 | `episode:98e176c18381…` | 43231728 (10000, 0) | 35727282 (7500, 19207) |
| `decisions[74]` | 10321786047 | 38 | 19 | 10000 | `episode:8d9bd6ba2ede…` | 43231728 (10000, 0) | 35727282 (7500, 19207) |
| `decisions[82]` | 10408186047 | 40 | 20 | 10000 | `episode:049e773e1d78…` | 43231728 (10000, 0) | 35727282 (7500, 19207) |
| `decisions[86]` | 10494586047 | 42 | 21 | 10000 | `episode:9a20437ae8a2…` | 43231728 (10000, 0) | 35727282 (7500, 19207) |
| `decisions[90]` | 10580986047 | 44 | 22 | 10000 | `episode:a327b70ec1d0…` | 43231728 (10000, 0) | 35727282 (7500, 19207) |
| `decisions[94]` | 10667386047 | 46 | 23 | 10000 | `episode:50bf58e1a1bf…` | 43231728 (10000, 0) | 35727282 (7500, 19207) |

#### `rain-shelter-comfort` `main`

| Decision | t | Call | Revision | Confidence | Episode the revision cites | Trash can score (expectation, travelMs) | Snack dish score (expectation, travelMs) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `decisions[7]` | 8766586047 | 5 | 1 | 7500 | `episode:b3a39c655468…` | 35731728 (7500, 0) | 17727282 (1500, 19207) |

#### `walk-crossings` `main`

| Decision | t | Call | Revision | Confidence | Episode the revision cites | Trash can score (expectation, travelMs) | Snack dish score (expectation, travelMs) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `decisions[10]` | 8853001000 | 44 | 1 | 7500 | `episode:7b3cc9f15c73…` | 38863981 (7500, 21000) | 38863098 (7500, 24818) |
| `decisions[14]` | 8939401000 | 45 | 2 | 8500 | `episode:7ca02df79d79…` | 41868842 (8500, 0) | 38864396 (7500, 19207) |
| `decisions[18]` | 9025786047 | 46 | 3 | 9500 | `episode:f829ff6392f5…` | 44870928 (9500, 0) | 38866482 (7500, 19207) |
| `decisions[24]` | 9112186047 | 49 | 4 | 10000 | `episode:7362ca7414e0…` | 46369308 (10000, 7000) | 38864862 (7500, 26207) |
| `decisions[27]` | 9198586047 | 50 | 5 | 10000 | `episode:0a9913afbe62…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[30]` | 9284986047 | 51 | 6 | 10000 | `episode:4e6dd2c55585…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[33]` | 9371386047 | 52 | 7 | 10000 | `episode:187f15bc800e…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[36]` | 9457786047 | 53 | 8 | 10000 | `episode:42f35b78c2c0…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[39]` | 9544186047 | 54 | 9 | 10000 | `episode:e826c4c0447c…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[42]` | 9630586047 | 55 | 10 | 10000 | `episode:08523af79f63…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[46]` | 9716986047 | 56 | 11 | 10000 | `episode:03a69ac768cf…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[50]` | 9803386047 | 57 | 12 | 10000 | `episode:8c0793b1d03a…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[54]` | 9889786047 | 58 | 13 | 10000 | `episode:8e69907249e2…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[58]` | 9976186047 | 59 | 14 | 10000 | `episode:35cf0e87c90e…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[62]` | 10062586047 | 60 | 15 | 10000 | `episode:29b5e7f8ece8…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[66]` | 10148986047 | 61 | 16 | 10000 | `episode:92284d9a6990…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[70]` | 10235386047 | 62 | 17 | 10000 | `episode:6a2ee1389e66…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[74]` | 10321786047 | 63 | 18 | 10000 | `episode:35cf4bf12b64…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[82]` | 10408186047 | 64 | 19 | 10000 | `episode:a3a9fd6759ad…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[86]` | 10494586047 | 65 | 20 | 10000 | `episode:065646548b7b…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[90]` | 10580986047 | 66 | 21 | 10000 | `episode:a6da87048ae1…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[94]` | 10667386047 | 67 | 22 | 10000 | `episode:9f1527d104f7…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[98]` | 10753786047 | 68 | 23 | 10000 | `episode:b0cdc96189f2…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |

#### `walk-crossings` `offline`

| Decision | t | Call | Revision | Confidence | Episode the revision cites | Trash can score (expectation, travelMs) | Snack dish score (expectation, travelMs) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `decisions[10]` | 8853001000 | 3 | 1 | 7500 | `episode:d4e5a9507d01…` | 38863981 (7500, 21000) | 38863098 (7500, 24818) |
| `decisions[14]` | 8939401000 | 3 | 1 | 7500 | `episode:d4e5a9507d01…` | 38868842 (7500, 0) | 38864396 (7500, 19207) |
| `decisions[18]` | 9025786047 | 3 | 1 | 7500 | `episode:d4e5a9507d01…` | 38870928 (7500, 0) | 38866482 (7500, 19207) |
| `decisions[24]` | 9112186047 | 5 | 4 | 10000 | `episode:3f7cec5aeaa4…` | 46369308 (10000, 7000) | 38864862 (7500, 26207) |
| `decisions[27]` | 9198586047 | 5 | 4 | 10000 | `episode:3f7cec5aeaa4…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[30]` | 9284986047 | 5 | 4 | 10000 | `episode:3f7cec5aeaa4…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[33]` | 9371386047 | 5 | 4 | 10000 | `episode:3f7cec5aeaa4…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[36]` | 9457786047 | 5 | 4 | 10000 | `episode:3f7cec5aeaa4…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[39]` | 9544186047 | 5 | 4 | 10000 | `episode:3f7cec5aeaa4…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[42]` | 9630586047 | 5 | 4 | 10000 | `episode:3f7cec5aeaa4…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[46]` | 9716986047 | 5 | 4 | 10000 | `episode:3f7cec5aeaa4…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[50]` | 9803386047 | 5 | 4 | 10000 | `episode:3f7cec5aeaa4…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[54]` | 9889786047 | 5 | 4 | 10000 | `episode:3f7cec5aeaa4…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[58]` | 9976186047 | 5 | 4 | 10000 | `episode:3f7cec5aeaa4…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[62]` | 10062586047 | 5 | 4 | 10000 | `episode:3f7cec5aeaa4…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[66]` | 10148986047 | 5 | 4 | 10000 | `episode:3f7cec5aeaa4…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[70]` | 10235386047 | 5 | 4 | 10000 | `episode:3f7cec5aeaa4…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[74]` | 10321786047 | 5 | 4 | 10000 | `episode:3f7cec5aeaa4…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[82]` | 10408186047 | 5 | 4 | 10000 | `episode:3f7cec5aeaa4…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[86]` | 10494586047 | 5 | 4 | 10000 | `episode:3f7cec5aeaa4…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[90]` | 10580986047 | 5 | 4 | 10000 | `episode:3f7cec5aeaa4…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[94]` | 10667386047 | 5 | 4 | 10000 | `episode:3f7cec5aeaa4…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |
| `decisions[98]` | 10753786047 | 5 | 4 | 10000 | `episode:3f7cec5aeaa4…` | 46370928 (10000, 0) | 38866482 (7500, 19207) |

#### `walk-crossings` `no-walks`

| Decision | t | Call | Revision | Confidence | Episode the revision cites | Trash can score (expectation, travelMs) | Snack dish score (expectation, travelMs) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `decisions[7]` | 8766586047 | 36 | 1 | 7500 | `episode:7b3cc9f15c73…` | 35731728 (7500, 0) | 17727282 (1500, 19207) |
| `decisions[10]` | 8852986047 | 43 | 2 | 8500 | `episode:6f20555bcaf3…` | 38731728 (8500, 0) | 35727282 (7500, 19207) |
| `decisions[14]` | 8939386047 | 44 | 3 | 9500 | `episode:7dd4048263af…` | 41731728 (9500, 0) | 35727282 (7500, 19207) |
| `decisions[18]` | 9025786047 | 45 | 4 | 10000 | `episode:dbd2e37ee964…` | 43231728 (10000, 0) | 35727282 (7500, 19207) |

In `cedar-growth` and `rain-shelter-comfort` the `offline` (fast-forward) runs keep their choice. There, the meal and the hungry decision fall in the same kernel call, and cognition settles only after a call ("Timing", owner decision). Their `live-vs-fast-forward` equivalences compare only the fields they declare, and they still hold.

## Per golden

| Scenario | Golden file | Reviewed change |
| --- | --- | --- |
| birth-and-parentage | [birth-and-parentage.json](../worlds/fixture/reference/goldens/birth-and-parentage.json) | Pack hashes, `cognition` (36 episodes, 23 revisions in each run). In `main`, 14 decisions gain learned refs and the features and lifted `not-perceived` exclusions they give, with the same selections. `uninterrupted` is one call, so no learned entry reaches a decision. State hashes unchanged. |
| boundary-walk | [boundary-walk.json](../worlds/fixture/reference/goldens/boundary-walk.json) | Pack hashes and `cognition` (3 episodes, 2 revisions) only. |
| cedar-growth | [cedar-growth.json](../worlds/fixture/reference/goldens/cedar-growth.json) | Pack hashes and `cognition`. In `main`, the keeper's choice at `decisions[7]` changes (above), with the walk, events, final state and hashes after it. `offline` is unchanged apart from `cognition`. |
| death-and-successor | [death-and-successor.json](../worlds/fixture/reference/goldens/death-and-successor.json) | Pack hashes and `cognition` (69 episodes, 43 revisions) only. |
| differential-perception | [differential-perception.json](../worlds/fixture/reference/goldens/differential-perception.json) | Pack hashes and `cognition` (1 episode, 1 revision) only. |
| favorite-snack-house | [favorite-snack-house.json](../worlds/fixture/reference/goldens/favorite-snack-house.json) | Pack hashes and `cognition` (6 episodes, 5 revisions) only. The scripted decisions it pins are unchanged. |
| fence-gap-portal | [fence-gap-portal.json](../worlds/fixture/reference/goldens/fence-gap-portal.json) | Pack hashes and `cognition` only, in all three runs. |
| food-decay-and-conservation | [food-decay-and-conservation.json](../worlds/fixture/reference/goldens/food-decay-and-conservation.json) | Pack hashes and `cognition`. 5 decisions gain learned refs and features, with the same selections. State hashes unchanged. |
| months-fast-forward | [months-fast-forward.json](../worlds/fixture/reference/goldens/months-fast-forward.json) | Pack hashes and `cognition` (104 episodes, 44 revisions). In `halves`, 24 decisions gain learned refs and features, with the same selections. State hashes unchanged. |
| rain-shelter-comfort | [rain-shelter-comfort.json](../worlds/fixture/reference/goldens/rain-shelter-comfort.json) | Pack hashes and `cognition`. In `main`, the keeper's choice at `decisions[7]` changes (above), with the walk, events, perception records, final state and hashes after it. `offline` is unchanged apart from `cognition`. |
| social-learning | [social-learning.json](../worlds/fixture/reference/goldens/social-learning.json) | Pack hashes and `cognition` (9 episodes, 6 revisions) only. The scripted decisions it pins are unchanged. |
| street-dwell | [street-dwell.json](../worlds/fixture/reference/goldens/street-dwell.json) | Pack hashes and an empty `cognition` only. |
| surface-marks | [surface-marks.json](../worlds/fixture/reference/goldens/surface-marks.json) | Pack hashes and an empty `cognition` only. |
| walk-crossings | [walk-crossings.json](../worlds/fixture/reference/goldens/walk-crossings.json) | Pack hashes and `cognition`. All three runs change the keeper's choice (above), with the walks, events, final states and hashes after it. The keeper now walks from the trash can, not the snack dish, so the `conception-walk` and `death-walk` steps record fewer events. The scenario's four pinned counts, `main-` and `offline-conception-walk-events` (36 → 26) and `main-` and `offline-death-walk-events` (20 → 17), are updated to match. Every mid-walk conception, death and interruption assertion still passes unchanged. |
| walk-out-of-den | [walk-out-of-den.json](../worlds/fixture/reference/goldens/walk-out-of-den.json) | Pack hashes and `cognition` (1 episode, 1 revision) only. |
| learned-snack-dish | [learned-snack-dish.json](../worlds/fixture/reference/goldens/learned-snack-dish.json) | New in part 3; see [The `learned-snack-dish` golden](#the-learned-snack-dish-golden). |

## The `learned-snack-dish` golden

Part 3 adds one scenario and its golden, and changes no other golden: `goldens:regenerate` wrote only this file. `resource.consume`'s new optional `consumerId` is additive, so no existing bundle moves.

The `main` run advances to 8700000000 (`before-meal`), feeds the keeper one unit at `fixture.snack-dish` (`meal`, `resource.consume` with `consumerId: fixture.keeper`), advances to 8726400001 (`hungry`), empties the dish with the keeper as eater (`dish-emptied`), and advances to 8740000000 (`later`). It ends before the next food delivery at 8748000000 and the scripted keeper entries from 8748000000 on. The `control` run is the same plan without `meal`. Its `dish-emptied` step takes the 3 units its dish still holds, where `main`'s takes the 2 the meal left, so that the dish is empty in both runs.

- **Decisions up to the meal match.** Both runs' four decisions up to 8700000000 are equal.
- **The meal forms the belief** (call 1). The keeper perceives the meal as its actor and forms `direct` episode `episode:a5cd09790d187d824176f974c950419d2ed3b00fd27396c88f7129863a13aaa1`. The dish still holds 2 units afterwards, so the episode supports `relieves-hunger` about the dish. Revision 1 of `belief:48c68890c9bc72810c331fce4e0547713f0c0e49fbbb19fd2012c7d02afc7dc0` (event `belief-revision:6ae30f76883b3bbaf8cb69846f7857df8ee32e87735cf02b6313c13ac7fc7462`) is formed at `initialConfidence` 7500, `active`, `direct-perception`, citing that episode.
- **The belief changes the hungry choice** (`decisions[6]`, 8726400000). In `main` the keeper selects `seek-food` at `fixture.snack-dish`. Its `beliefRefs` are `learned:belief:48c6…@1`, its `memoryRefs` are `learned:episode:a5cd…`, and the dish's `expectation` is 7500. In `control` it selects `fixture.trash-can`, where it stands, with empty `beliefRefs` and `memoryRefs`, as `favorite-snack-house` does at the same time.
- **The emptying revises the belief** (call 3). While the keeper walks to the dish, `dish-emptied` leaves it empty. The keeper's episode of it (`episode:8185b0a2…`) contradicts the belief. Revision 2 (`belief-revision:f60b2440c87354400f6897693152331682fa1422a59b521afc98dc34ed903f76`, previous revision `belief-revision:6ae30f76…`) has confidence 7500 − `weakening` 5000 = 2500. That is below `contradictedBelow` 3000, so its status is `contradicted`. Revision 1 and its episode stay in the run's `cognition`.
- **The next hungry decision selects what the control selects** (`decisions[7]`, 8726400001). The emptying makes the keeper's selected target impossible, which brings its decision forward. A `contradicted` belief is not given to a decision, and the empty dish is `unavailable`. So the keeper selects `fixture.trash-can`, with empty `beliefRefs`. Its meal there at 8726400002 forms the trash-can belief (`belief:f594a2a4…`, revision 1, 7500), as in the other scenarios.
- In `control`, the emptying contradicts a belief not yet formed, so it forms none. The control's only belief is the trash-can one from its meal at 8726400000.

## Opt-outs

A scenario document opts out with `learning: "off"` ([scenarios](../packages/simulator/docs/scenarios.md#cognition)). Two documents do, and no scenario with a golden does:

- `worlds/fixture/reference/long-runs/long-run-30-days.json` and `long-run-one-year.json`, the Wave 1 long-run qualification documents. Their purpose is to pin routine (scripted-only) behaviour: their declared `small-step-vs-aggregate` equivalence requires the daily live run and the one-call fast-forward to reach the same final state. Under the decided timing, cognition settles only between calls, so the live run learns from the keeper's meals and the aggregate run never does. With learning on, the keeper's later choices differ and the equivalence fails by design: the per-PR short-horizon qualifier (`tests/ci/qualify-wave1-long-runs.test.mjs`) reports `small-step-vs-aggregate differs in finalState`. Opted out, their actors still perceive and form episodes, and every run is as before.

No scenario under `scenarios/` opts out. `favorite-snack-house` and `social-learning` pin scripted cognition. Their decisions, refs and selections are unchanged: the beliefs their runs form settle only after the calls that decide. So neither needs to opt out.

## Parity harnesses

The Journal parity harness (`apps/runtime/test/journal-parity.ts`) runs each scenario call through the journal use cases. The journal does not hold learned cognition yet; that is the storage and native-owner Objectives. So its kernel port carries the call's `learnedCognition`, as the pure runner gives it, and journaled runs still match these goldens.

The native-owner long runs (`native-parity.long-run.test.ts`, qualification only, not per-PR) drive the native owner. The owner settles no cognition until the native-owner Objective, so the five changed runs above (`cedar-growth` `main`, `rain-shelter-comfort` `main`, and `walk-crossings` `main`, `offline` and `no-walks`) are expected to diverge there until it lands, as is `learned-snack-dish` `main` (part 3), whose hungry choice is the learned one. The per-PR native subset (`birth-and-parentage` and `food-decay-and-conservation`) keeps its state hashes.

The autonomous parity harness (`apps/runtime/test/world-owner/autonomous-parity.ts`) compares the native owner, in every mode, with an independent pure-kernel reference on the semantic hash. The owner settles no cognition, so the reference makes the runner's call without its `learnedCognition` until the native-owner Objective. Without that, every run whose decisions read a learned entry differs on the semantic hash, `food-decay-and-conservation` in the per-PR pair included, since its decision records carry learned refs. With it, the per-PR pair (`autonomous-parity.postgres.test.ts`) and the long runs (`autonomous-parity.long-run.test.ts`) compare the owner with a reference that learns no more than it does.
