# Wellbeing policy and state

`WorldBehaviorPolicy.wellbeing` is an optional `WellbeingPolicy` (`schemaVersion: 1`) that requires
`environment`. `thirstPerInterval`, `healthLossPerInterval` and `healthRecoveryPerInterval` are
integer basis points per decision interval, 0 to 10000. `urgentHunger`, `urgentThirst` and
`criticalHealth` are integer basis points, 1 to 10000.

`WorldState.wellbeing` holds one entry per needs actor, in object-id order, at most 12,800:
`{objectId, thirst, thirstRemainder, health, healthRemainder, comfort, integratedAt, danger?}`. It is present
exactly when the policy has wellbeing.

- `validateWellbeingPolicy` and `validateWellbeingState` throw `WellbeingValidationError` at
  `policy.wellbeing...` or `state.wellbeing...`.
- `wellbeingDisagreement(policy, state)` names the first bad path: entry count, object id,
  `integratedAt` unequal to the actor's `needs.integratedAt`, a remainder not below the decision
  interval, or a comfort the needs do not derive.
- `deriveComfort` is the one comfort rule. An actor is `uncomfortable` with sorted causes `hungry`
  (hunger ≥ `urgentHunger`), `thirsty` (thirst ≥ `urgentThirst`) and `wet` (wetness ≥ the
  environment's `discomfortThreshold`).

`reduceWorldEvent` applies four version-1 events, which the kernel emits:

- `wellbeing.integrated` replaces thirst, health, their remainders and `integratedAt` (which must
  never go backwards). Optional `danger` records the current space, entry time and next warning
  index (`null` once spent). A null danger clears exposure. Omission preserves it. The event
  alone carries the warning text in `dangerWarning`.
- `needs.threshold-crossed` `{objectId, need: "hunger" | "thirst", value}` and
  `health.threshold-crossed` `{objectId, threshold: "critical", direction: "entered" | "left",
  health}` change no physical field.
- `comfort.changed` `{objectId, comfort, causes}` sets the entry's comfort.

[word-budget]: # (220)
