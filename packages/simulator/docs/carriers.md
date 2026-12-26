# Carriers

In an ordinary private game with `carrying: true`, give a loose thing world mobility and
these confirmed plain facts. For example, a cart on a road might have

| Fact | Value | Meaning |
| --- | --- | --- |
| propulsion | `pull` | The act that moves it, one of `pull`, `row`, `ride`, `drive` |
| runsOn | `["road"]` | Nonempty list of allowed destination `ground` phrases |
| seats | 3 | Maximum visitors aboard |
| riderMass | 70000 | Grams per visitor aboard, before belongings |
| mass | 40000 | Empty mass in grams |
| bears | 250000 | Maximum payload in grams |

Set `moves` to `rolled` for wheel and footing rules. Give it an open container to load with
`put`, and a material for ordinary breakage. Each traveller can `board` or `disembark` by
handle. A puller stays on foot. Other operators board first. Travelling takes the carrier
handle and an exit name. One turn moves everyone aboard, the operator, their belongings
and the carrier with its contents. The payload includes nested contents, riders and their
inventory. Excess weight stops departure. The way bears the empty thing and payload too.

A visitor can `tip` a carrier against a nearby exit. Everyone gets off there. Cargo stays
inside. The carrier braces the way until displaced or broken. Claims protect against
tipping and damage. A stationary carrier stays behind when its operator walks away.
