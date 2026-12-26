# Carriers in living worlds

An ordinary mobile thing carries a party and its cargo in one crossing. Use a visitor policy
with `carrying: true`, world mobility for the carrier and an open container for cargo.
For a cart carrying three passengers behind a puller, give the thing these plain facts.

| Fact | Example | Meaning |
| --- | --- | --- |
| propulsion | `pull` | The operator walks with it. For `row`, `drive` or `ride` the operator rides too. |
| people | 4 | Party size, including the operator. Use 1 for a solo mount. |
| runsOn | `["road"]` | Allowed destination `ground` phrases |
| riderMass | 70000 | Grams for each person aboard before belongings |
| mass | 40000 | Empty mass in grams |
| bears | 215000 | Payload ceiling in grams |

Use `moves: rolled` for wheel and footing rules. A material enables ordinary breakage.
Use `visitor.mobility` with `placeInContainer` to load the carrier. For a solo journey,
take control with `pickup`. For a party, use the existing [lift](../../domain/docs/people.md#lifts)
request and acceptance for each companion. Whoever initiates `visitor.move` operates
the carrier. Pulling and rowing take both hands for handles or oars, driving takes one
for the controls and riding leaves both free. The carrier bears its own weight.

The crossing checks all inventories and permissions before anyone moves. Rider mass,
rider belongings and nested cargo above the payload ceiling stop the party. The way
also bears the carrier and anything the puller holds. One shared move advances time.

Use `let-go` for a party or `drop` for a solo operator to leave it behind.
Use `visitor.brace` on the released carrier to tip it against a way. The usual
ownership, breakage and [brace](fastenings.md) rules apply.
