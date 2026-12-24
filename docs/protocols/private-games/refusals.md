# Refusals

An accepted action advances exactly one [turn](../../world-and-play.md#words-with-no-special-meaning). A legal request the game refuses still returns
HTTP 200 with `refusal.code` and a sentence in `refusal.reason`. It appends to the refusal list without changing the turn
or the journal. A newer engine may add codes, so `@clockgrove/client` decodes a code it does not
know as a refusal with its raw `code`, its `reason` and `unknownCode: true`. In every game,
cave and expedition included, `light` on a burning light is refused `light-unchanged` ("The
lantern is already lit.") and so is `extinguish` on one already out ("The lantern is not lit.").
The codes are as follows.

| Rule family | Codes |
| --- | --- |
| Progress | `won`, `turn-limit` |
| Travel | `not-joined`, `unknown-space`, `no-exit`, `too-dark`, `entry-denied` |
| Discovery | `unknown-target`, `group`, `not-light`, `light-unchanged` |
| State conditions | `state-condition` |
| Mobility and policy | `policy-denied`, `unavailable`, `anchored`, `space-only`, `invalid-crossing`, `wrong-placement`, `not-held`, `inaccessible`, `full` |
| Tool use | `unknown-use`, `same-object`, `tool-unreachable`, `target-unreachable`, `tool-unsupported`, `target-unsupported`, `missing-physics`, `unusable`, `already-opened` |
| Referee | `no-effect`, `referee-off`, `referee-budget`, `referee-unavailable` |
| Characters | `unknown-character`, `not-present`, `declined`, `board-changed` |
| Expeditions | `confirm` |
| Structures | `would-fall`: the act would bring parts down on the visitor or someone beside them. The journal keeps `{kind: "warned", action}`; the same act as their next goes ahead ([structures](../../../packages/simulator/docs/structures.md#the-warning)) |
| Holdings | `needs-piece`, `not-held` |

[word-budget]: # (233)
