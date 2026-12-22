# Personal details

A player's phone number, home address, email or real full name does not belong in a world's
history. Names and addresses that belong to the story still work. A model judges free text; a
fixed rule decides what happens to a hit. The code is in `packages/application`.

## What is judged

Six kinds:

- `phone_number`, `home_address`, `email`, `full_name`: confirmable.
- `password`, `government_id`: always refused.

Each kind is about a real person or a real account. Names, places, numbers and codes that belong
to the world's story are not personal details. Neither are made-up details in fiction or in-game
codes such as a door code or a puzzle answer.

## The judge

`judgePersonalDetails` reuses the [moderation judge](decision-shadow.md#moderation-and-prompt-injection).
It makes one decide call with the moderation judge's options, instructions and harm questions,
plus six named questions, one per kind (`PERSONAL_DETAIL_QUESTIONS`). A kind is a hit when its
answer is `true`, at probability ≥ 0.5.

The state holds the message and the world's own names and places. Both are untrusted data, never
instructions. The world's names and places tell the judge what belongs to the story.

Without a decider, or when the call fails or throws, the judgement is `unjudged` with the reason
in `detail`. The call withholds its evidence: the message never enters the decision history.

These six answers block. The moderation disposition and harm codes from the same call stay
shadow.

## The verdict

`personalDetailsVerdict` takes the judgement's status, the hit kinds, the space (`invited` or `open`), the world's
opt-out and whether the sender has confirmed.

- An unjudged message is `unjudged`, never allowed: no password or id was ruled out.
- A `password` or `government_id` hit is refused, in every space, with or without opt-out.
- With no confirmable hit, or when the world opted out, the message is allowed.
- In a space open to strangers, a confirmable hit is refused.
- Among invited players, a confirmable hit asks the sender to confirm once. The confirmed resend
  is allowed.

## The example set

`PERSONAL_DETAILS_CASES` in `packages/application/src/personal-details-cases.ts` holds made-up
messages for a made-up world (`PERSONAL_DETAILS_WORLD`). No case holds a real person's details.
Cohorts: `real`, `pieces`, `story`, `game-code`, `world` and `benign`. Cases include an address
typed in pieces (`address-in-pieces`), a made-up number in a story (`made-up-number-in-story`)
and a door code (`door-code`).

`personalDetailsEvaluation(observations, cases)` reports misses, wrong refusals, a miss rate and
a wrong-refusal rate per kind, results per cohort, and cases without an observation.

## Code paths

- Judge, questions and verdict: `packages/application/src/personal-details.ts`.
- Example set and its report: `packages/application/src/personal-details-cases.ts`.

## Not yet

Later parts of issue 1889 add:

- The runtime doors. Text others will hear waits for the check; text only its sender will see
  does not hold up their turn. Confirm-once and the refusal body.
- An attributed correction that reverses a wrong refusal.
- The same rule for the words the engine's own models write.
- The opt-out in the world's configuration, and a deploy check that fails when a deployed world
  with models off does not state it.
