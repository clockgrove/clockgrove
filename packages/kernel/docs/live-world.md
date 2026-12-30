# Live rows and the running fingerprint

A world's state is kept in rows, not in one document. Each thing has its own row, so an act
reads, writes and hashes only the rows it touches (issue #1964). This page is the contract for the
row store, `RowStore` in `src/live-world/rows.ts`, and for the world's rows, `LiveWorld` in
`src/live-world/world-rows.ts`. The executor writes an act's changed rows through it (see
[acts on a live state](executor.md#acts-on-a-live-state)).

## Rows

- A row is `[table, key, value]`. The table and key are non-empty strings, and the value is any
  canonical value except `undefined`. A store holds at most one row at each address.
- `RowStore.from(rows)` builds a store and hashes each row once. A repeated address is refused with
  `RowStoreError`.
- Values are kept as given. A caller must not change a value after writing it, because its digest
  would no longer match.
- `rows()` lists every row, sorted by table and then by key in UTF-16 order. It touches the whole
  state, so it is only for snapshots and full checks.

## Transactions

- `begin()` opens the store's one transaction. A second `begin()` while one is open is refused.
- `read(table, key)` returns the value, or `undefined` when the row is absent.
- `write(table, key, value)` puts the value at once, so later reads in the same transaction see
  it. Writing `undefined` deletes the row. The first write to each row keeps the row's earlier
  value for undoing.
- `commit()` keeps every write. `rollback()` puts back every row the transaction wrote. Both close
  the transaction and return the access report.
- A rollback always finishes. It puts back every row and the fingerprint, telling the observer of
  each, and closes the transaction; only then does it throw the first error the observer threw.
  The rows and fingerprint are then exact but the observer's index may not be, so the store
  refuses any further transaction, and a live world built on it refuses every later act. Its owner
  rebuilds it from its rows (`LiveWorld.fromRows(live.rows())`).
- The access report is `{ reads, writes }`. Each list holds `[table, key]` pairs sorted by table,
  then key. `writes` holds only the rows whose content differs from where the transaction began,
  so a row written back to its old value is left out. The report is a record for tests and
  measurements. Nothing decides on it.

## Holds

- `hold()` remembers where the store stands across the transactions that follow, so an owner can
  put back acts that were already committed. `undo()` restores every row written since, `keep()`
  leaves them, and `changes()` lists the rows that differ, with each value before and now.
- Holds nest and close innermost first. One kept inside another is still undone with the outer one.
  A hold keeps only the rows written since it began.
- `undo()` always finishes, as a rollback does, and then throws the first error the observer threw.
  `undo(restored)` first calls `restored` once every row is back, so an owner's own record of the
  world never stands apart from the rows, whatever the observer threw.
- `fork(observer?)` gives another owner a store with the same rows, hashing none of them again.

## Fingerprint

- A row's digest is the SHA-256 of the canonical bytes of `[table, key, value]`, read as an
  unsigned 256-bit integer (`rowDigest`).
- A store's fingerprint is the sum of its rows' digests modulo 2^256, written as 64 lowercase hex
  characters. The sum ignores order, so stores with the same rows have the same fingerprint, however
  they were reached. A changed value changes its row's digest, and so the sum, unless SHA-256
  collides.
- The store keeps the sum as it runs. Reading it hashes only the rows written since it was last
  read, so a row undone or written again before then is not hashed, nor is the rest of the store.
- `fingerprintOfRows(rows)` computes the fingerprint from scratch. A full check compares it with the
  running one.

## Counted steps

`steps()` returns the reads, writes and rows hashed since the store was built. Each is counted
where it happens, so the count cannot drift from the code. Measurements compare the steps of the
same act in stores of different sizes.

## A world's rows

`worldRows(state)` lists a `WorldState` as rows, and `worldStateFromRows(rows)` gives back the
identical state, validated. `worldValueFromRows(rows)` skips that validation, for a store that
checks the state by its hash. All touch the whole state, so they are for building, snapshots and
restarts only. PostgreSQL stores these rows, with the header in the partition's document (see the
[database runbook](../../../docs/runbooks/database.md#journal-tables)).

- Each item of a per-thing collection is its own row, keyed by its id:

  | Table | Collection | Key |
  | --- | --- | --- |
  | `thing` | `entities` | `objectId` |
  | `wellbeing` | `wellbeing.entries` | `objectId` |
  | `plant` | `ecology.plants` | `objectId` |
  | `perishable` | `ecology.perishables` | `objectId` |
  | `water` | `ecology.waterHolders` | `objectId` |
  | `lifecycle` | `lifecycle.entries` | `objectId` |
  | `household` | `lifecycle.households` | the name itself |
  | `lineage` | `lifecycle.lineage` | `objectId` |
  | `fuel` | `elements.fuels` | the thing's id |
  | `reading` | `elements.things` | the thing's id |
  | `mass` | `elements.masses` | the thing's id |
  | `asset-binding` | `assetBindings` | `bindingId` |
  | `surface-carried` | `surfaces.carried` | `JSON.stringify([objectId, channel])` |
  | `visitor` | `visitors` | `JSON.stringify([principalId, worldMembershipId, personaId])` |

- One header row, `world`/`header`, holds the rest of the state, the tables its collections went
  to (`rowed`), and which of them a policy orders (`ordered`): those whose items are not in
  ascending key order. Carried records sort by holder, then channel, which their JSON keys follow
  unless a name holds a space, `!`, `"`, `\` or a character JSON escapes. Each item of such a collection gets a rank row of its own as well, in the
  table beside it (`perishable-rank`, say), keyed like the item, whose value is the item's position.
  The header never lists the items. A collection whose items lack a unique key stays whole in the
  header.
- `worldStateFromRows` and `worldValueFromRows` refuse a header naming a table no collection uses or
  a repeated table, rows of a table the header does not name, a row whose key is not the one its item
  gives (the state hash cannot show it, because the state drops the keys), and, for an ordered collection, ranks that are not exactly
  one per item numbered from 0, or that put its items in ascending key order. It sorts such a
  collection by rank.
- `writeWorldRows(transaction, before, after)` writes the header, each item that is not the very
  value it was before, and each rank that changed. It reads each row before writing it, and refuses a store that does not hold
  `before`. Finding the changed items walks each collection; an act on a place writes its own rows.

## A live world

`LiveWorld.from(state)` validates a state once and builds its rows. The owner keeps it between acts
and hands it to `executeWorldKernel(input, { mode, live })`. `live.state` is the current state, and
`live.fingerprint` is its rows' running fingerprint. `LiveWorld.fromRows(rows)` rebuilds one from
rows, such as a snapshot's. `stage(next)` is the executor's step: it writes the rows of `next` in an
open transaction, which the executor commits, moving `live.state` on, or rolls back. The store is
private, so its rows always hold `live.state`; `live.steps()` and `live.rows()` read it.
`live.adopt(next)` moves it to another state of its lineage by the rows that differ.

An owner also has, each at the cost of what changed:

- `live.version()`, the world as it stands, to read later: `current()` names it and `state()` puts
  it together. `version.item(table, key)` reads one item of it, and `thingsOf(version)` one thing,
  touching no other row. The newest version is the rows themselves; an older one keeps only the
  values that acts since replaced, noted as they are written and counted in `steps().noted`. No act
  copies or merges them, and a version nobody holds is freed.
- `live.hold()`, a store's hold that also restores the version; its `changes()` are the rows to store.
- `live.moveClock(time)`, which writes the header's time alone.
- `live.fork()`, a world of its own with the same rows, and `live.thing(id)`, one thing.
- `live.physicalHeader`, the header row without private cognition, as it is stored.
- `result.place`, on the result of an act that ran on a place: that place before the act. No spread,
  comparison or serialisation of the result holds it.

`LivePartition` in `@clockgrove/application` is the runtime owner's use of them. The place owner's
journal steps each act on it and stores the rows `changes()` lists. It keeps the act once queued for
its write, and puts it back when it is refused, throws or runs another way. A visitor's act, first or
later, begins on the same live world, and what follows it (the world graph, standing sounds, scene
cues) looks up only the things it needs. The visit's own rules read a place too
(`live.place(seeds)`). They read the visitor's room, named things, holdings and sound sources.
For speech, the live observer index selects candidates within the sound range of the room origin.
The audience resolver checks their actual poses and senses. A pickup requests guard evidence only
for visible owners. An open plot or offer also needs each party's goods (`visitorGoods`).
Withdrawing a media item, the referee's acts, acts on
amounts and making or accepting an offer of whole things or declared amounts read the whole state.

## The state hash

A state's recorded hash is the fingerprint of the rows of its physical part, without private
cognition (`scriptedCognition`, `confrontationMemories`). `worldStateFingerprint(state)` computes
it from scratch. `live.stateHash` keeps it running: the store's fingerprint with the header row's
digest replaced by the digest of that row without the private members, so reading it hashes one
row. The simulator and application record the same value. The header retains at most two household
names, preserving the recorded reference worlds. Larger rosters use keyed rows, even when a place
sees only one home. In the same way the header holds at most 32 materials, and a world with more has
`fuel`, `reading` and `mass` rows. A migration gave stored partitions this layout
([ADR](../../../docs/adr/clockgrove-adr-sql-canonical-encoder.md)), so a partition in another one is
refused. Replays, branch manifests and snapshots recorded before it can't be rewritten, so checking
them also accepts the fingerprint with both inline.
A partition state stored before #1964 carries the SHA-256 of the canonical bytes of its physical
part; `worldStateHashMatches` still accepts that form, and its next command records the new one.

- The input's `partition.state` must be the live state itself, otherwise the act is refused with
  `invalid-input` at `partition.state`. The partition is not decoded again, and the mutation
  snapshot leaves it out, because the live state is frozen.
- After the reducers, the executor writes the changed rows, then runs the invariants and the delta
  check, and builds the whole result. A refusal there, or in `executeWorldKernel`'s own result,
  rolls every row back and the live state stays as it was. A kept act commits and moves
  `live.state` on to `result.state`.
- The result's `access` is the transaction's report, and a refusal carries it as `outcome.access`. An
  act that ran on the whole state reports every row as read, and so does one refused before it wrote
  anything (`live.wholeRead()`). An act tried on a place and run again whole reports both. A whole
  read's list of rows is built only when someone reads it. The report decides nothing.
- A live world that cannot take the rows (a transaction already open, or rows that do not hold its
  state) is refused with `invalid-input` at `options.live`.

The simulator's scenario runner keeps one live world per run, and its rule look-ahead runs on it
too. The advance then adopts or discards the look-ahead's states with `adopt`. It builds a new
live world only when its state came from elsewhere, such as a restart.

## Place indexes

A live world keeps indexes beside its rows (`PlaceIndexes` in `src/live-world/indexes.ts`): things
by space, by the shelter they stand in (`locationId`) and by the container holding them, asset
bindings by the thing they bind, carried surface records by the thing carrying them, shelters with a
declared cover by their space, carried records whose key may sort apart from them, food, water and shelters (`sought`), whatever a
region's edit is checked against, whoever has still to cross a portal by that portal, things by the component ids an author gave them, whatever names a
thing, individuals by name, visitors by what they name, and every made amount, actor, portal, plant, perishable and water holder. The row store tells them of every row it places, by building, a write or a
rollback, so they always agree with the rows. A write keeps its undo entry before the row is
placed, so a write that fails part way is still put back by a rollback. Each lookup and each entry
moved is counted.

## Acts on a place

A place is part of the live state. Its own things are every thing in some spaces (those named, and
those of the things named), the things named without their spaces (`seeds.named`), and whatever
is held or sheltered by one of those. Beside them are the header, their per-thing
records, and the things a rule only asks about, including chosen targets, every portal,
whoever has still to cross a portal the seeds name, and what the owner lists in `seeds.referenced` (what burns or sounds, say). Each of these, and each
of `seeds.named`, comes with only
what holds or shelters it, never with what else that shelter or container holds. Only a step running full decision queue, wellbeing
and lifecycle checks needs every actor. The sides of a guarded anchor graph
depend on every portal. The whole lineage of the dead is there too: no thing leads to it, and the
living name their parents in it. Actors and the lineage have caps of their own, and portals belong
to the map. `live.place(seeds)` reads it through the indexes in a transaction and returns it
as a `WorldState` of its own, so building it costs the place's size, not the world's.

- `place.stage(next)` writes the rows that differ between the place and `next`, and the header with
  the place's header fields. A place is staged once, and is refused (`NotOnAPlace`) when only the
  whole state says what to write: an item made whose id the world holds elsewhere, or a new order of
  a collection a policy orders. `place.release()` closes the transaction when nothing is written.
- A collection a policy keeps in its own order (perishables, say) keeps that order in the place:
  the place reads the ranks of the items it holds and sorts by them, and never reads or hashes the
  others. Writing the header rehashes no order. An act that adds or removes items of such a collection
  writes only the ranks that changed.
- When the place is not a valid state on its own (a reference out of it that validation follows),
  `live.place` gives the whole state, marked `whole`, in the same transaction, so the access report
  keeps what the attempt read. The act then runs on the whole state, with the same result.
- `live.current` names the live state without putting it together: the whole state once it is,
  else a stand-in holding only the header's fields. An owner passes it as `partition.state` with
  the world as `options.live`; `live.holds(state)` is how the kernel checks it.
- After an act on a place, the whole state is not put together. `live.state` puts it together from
  the rows, the first time someone reads it, and counts each
  item in `steps().materialized`. The act's result `state` and `projectionDelta` are getters that
  do the same, so serialise a spread copy of such a result, never the result itself.
- Every command says what it reads, in the `scope` of its own registration; the world's registries
  refuse one without (`missing-registration-part`). See [the place of an act](#the-place-of-an-act).
  Every check runs on the place. Outside [quiet intervals](#quiet-intervals) the queue is checked whole: the place holds every
  actor and every thing a scheduled item names. The confrontations and the scripted cognition record
  are checked whole too, so the place also holds each confrontation's origin, each
  place an outcome sends someone to, and each target and attribution a scripted entry names. A pack
  is validated, and what an act reads of its ecology (each declaration's index, whether a plant
  spoils) prepared, once per pack, when a world is born or opened, so an act never traverses what
  the pack declares. On a place, `ecology.state-matches-policy@1`
  compares only the plant, perishable and water records the place holds with their declarations,
  in declared order, and asks each declared thing in the place to have its record
  (`ecologyPlaceDisagreement`); it does not read the declarations of things elsewhere. Outside production, `executeWorldKernel` also runs each act on a place on
  the whole state and refuses it at `options.live.place` if the two differ.
- Outside quiet intervals a step of time (`world.advance`) runs on the place of what time alone changes (`timed` seeds): every
  actor, plant, perishable and water holder, whatever a scheduled item or a declared process names,
  the covers in a space where an actor is walking, whoever has [promised to go](characters.md#asking)
  somewhere by then with what they carry, whoever takes an [order](orders.md) on by then with what its
  step asks about, each built room that a
  [claim](../../domain/docs/claims.md) lapsing by then would clear, and the room of each actor whose decision falls due
  on the way, in the order they are dispatched and up to as many as the step may decide, with what they could seek (a [resident](../../domain/docs/work.md) seeks and works only in its room). A plain thing has no time of its own, so none is read. Work
  that falls due costs by its events. The look for due work an owner makes before an act at a later
  time is the same step, `lazy`.
- `live.replay(event)` applies one journaled event. `time.advanced` reads and writes the header alone.
  The events in `REPLAYED_ON_A_PLACE` read the header and the place of the things they happen to. What
  they only ask about (whom a promise is to, the target of a choice) is read without its room, as is
  everything a social event names. They are all but the edits an author makes to the
  world itself (its entities, portals, spaces, rules and assets). A change of weather names no thing,
  and the surface zones it settles are in the header. Those others, or one the place cannot take, run
  on the whole state.
- A place reads the other end of a tie touching a selected thing, without its room or contents.
  Acts and looks supply policy fastenings. Without a policy the material ties supply the ends.
- `live.within(objectIds)` lists those things and everything inside them, through the container index.
- `lookAsVisitorOnLiveWorld(policy, anchor, live, holders)` answers a look from the anchor's place:
  the anchor and, when the pack makes it dark, the spaces whose flames light it (`lookSpaces`). It
  takes `holders`, a lookup from thing to holder (`HolderLookup`) that whoever owns the possessions
  keeps, changing only the entries an act changed; the look reads only the holders of the things in
  view. It finds the pack's items for the things in view through the pack's own indexes, built once
  per pack (`indexVisitorMap`, called where the runtime and a private game load the pack, with the
  indexes of its bindings and facts). A visitor's act finds what the pack says
  of a thing, the conditions on its state, the players its media name, and whether senses matter at
  all, through the same indexes. They are kept by the
  pack's own lists, so a map made around those lists for one act finds them again. A photo or
  recording a visitor brings extends the index and never makes the pack be walked again: a private
  game adds it to its own list (`addVisitorItem`), and the runtime keeps what was
  brought in a list of its own beside the pack's (`VisitorMap.brought`), whose index lies over the
  pack's, so the pack's list is not copied either. The ordinary
  `lookAsVisitor` keeps taking the possessions list and indexes it once per list.
- In the runtime, a visitor's look is answered by the owner of their space (`SpaceDO.lookAround`),
  without waiting for its turn among acts. It reads the place the owner's journal keeps for its acts
  (`KeptLooks`), and waits for any act it shows to be written first, even when PostgreSQL already
  stands at the same head: another writer may have taken it, and then the look reads the place
  whole. When no act has loaded the place, the look reads it whole from PostgreSQL and keeps it for
  the looks after it. When another writer has moved the place on, one look reads it whole, and the
  looks after it read what that look kept until an act reloads the journal's memory. A look also
  reads it whole when its owner cannot be reached.

### The place of an act

`src/scopes.ts` holds the scopes, one for each kind of command, from a payload nobody has checked yet:
the things in the fields that name them (never a kind, a reason or what someone says), a plot's goods, those of an offer accepted, the edit of a region. Someone or something an act only asks
about, such as who is let use a plot or is made an offer, is `referenced`, so their room is not read.
`commonSeeds` adds what every act's checks ask about: whatever the queue, a confrontation or a learned
belief names, and while time passes each place an actor [believes a thing to be](belief-acts.md) or
wants it put. A command of the world itself declares its scope in its `WorldAct`, a visitor's act what
it `reads` in its [family](visitor-families.md). One that may stop a walk reads what the kernel does
to stop it (`visitorStops`). A [character's own act](characters.md) reads the character; when it goes, its room and what
goes along as well, and of the room it goes to only the frame.

- A step of time may lead someone to a room its place does not hold. The act then stops there
  (`needRoom` in `src/world/executing.ts`), its rows are put back, and it runs again with that room and those of whoever is
  walking, then with every actor's. The world's food, water and shelters come too only when someone other than a resident decides there. After three rooms, or when the place cannot take the change, it
  runs on the whole state, with the same result. A refusal that names a thing by its position in the
  state also runs there, since only the whole state knows the position. `access` reports every try.
- What a rule asks of the rest of the world is answered by the indexes, never by reading it:
  how many things there are, whether any has an id a birth would take or an asset bound to it, and whether anything still names one
  of the dead (`elsewhere`).
- A decision's trace, unless a resident's, names every food, water and shelter in the world
  ([utility](utility-decisions.md#candidates-features-and-score)), so a step with such a decision due reads
  each one's row. The index keeps their ids in order as each joins or leaves, so only the place's other
  ids are sorted (`steps().sorted`) and merged into them.
- One event is reduced once per act, on the place. The reducer then checks the records the event
  changed, their neighbours in an ordered list, and the things that name one of them
  (`nextWorldState` in the domain). A changed list of things carries what changed (`withEntities`), and
  references kept with the list say who names a thing, so no other thing is looked at; anything it cannot tell goes to the check of the whole
  state it was given, so a refusal reads the same. `checkedStateRecords()` counts them for tests.

`test/act-steps.journey.test.ts` counts the steps of moving a thing and of putting one in another,
an undo, one look for due work, replayed events (time passing and weather among them) and one
visitor's look at 128, 1,280, 12,800 and 50,000 things, and they are the same at every size.
`test/place-steps.journey.test.ts` does so for a replayed walk into another region, for weather and
an act elsewhere while a resident shares a shelter with every other thing, and for a visitor opening
a box or playing a recording. In a village with weather, plants, plots and trades,
`act-scopes.journey.test.ts` in the simulator asks every registered command and steps of time at two
sizes, and `visitor-steps.journey.test.ts` in the application does so for each kind of visitor's act.

## Whole-state checks

An act on a place checks only its place, so every check that reads a world's state runs over the
whole of it where the whole world is in hand. `worldStateChecks()` names them: the checks an input's
state passes when it is decoded (`input.state-valid`, `input.pack-valid`,
`input.confrontations-match-policy`, `input.scripted-cognition-matches-policy` and, given the
schedules, `input.decision-queue`), then every registered precondition and invariant not tied to
particular commands. A check tied to a command checks that act and runs with it.

- `checkWholeWorld(state, pack, schedules?)` runs each of them over the whole state, invariants with
  no events (the state compared with itself), and returns the first refusal. Given a pack with no
  behaviour policy (`PolicyFreePack`, its pinned archetypes only), it runs those that read no policy,
  `worldStateChecks({ policyFree: true })`: the state's validity, the entity budget with its
  pinned archetypes, the actor bound and the needs' integration. Such a world runs no acts, so
  nothing would integrate its actors' needs later: `world.needs-integrated-through-now@1` then
  asks that they are integrated up to its [clock](../../../docs/world-and-play.md#time), not only never past it as with an act's lazy
  integration.
- When a pack's seed world is built, the seed run (`seedGenesis`, `previewSeedProjection`) runs it on
  the seeded world and its schedules, and refuses with `INVALID_INITIAL_STATE` at `manifest`. The
  simulator's `pack build` runs that seed run before it writes the artifact, and a world's birth runs
  it too.
- On a restart, an owner opens its live world with `openLiveWorld(stateOrRows, pack, schedules?)`,
  which builds it and runs the checks, throwing `WholeWorldRefused` with the refusal. The
  simulator's scenario runner opens every live world it builds this way, with its decision queue,
  and opens the restored world at a `restart` step before it reports it restored. `LiveWorld.from` stays for
  tests and tools without a pack.
- `observeWholeWorldChecks(listener)` reports each check run and the number of things it ran over,
  for tests and measurements. `test/whole-state-checks.journey.test.ts` in the simulator shows each
  moment runs every check, and that a restart refuses a world one check refuses.

Acts on the whole state keep every check over the whole state.

Still whole-state: an author's edit when it is replayed, a trial of a live model's choice, a guest's perceptions
feed, the visitor map and plot reads, which read the place from PostgreSQL each time, the
schedule queue an owner replaces (created and checked whole as input), and reading
`live.state` after an act on a place. A place takes household names from the lives and lineage it holds. Empty households
stay in their own rows. Local visitor interactions that run no decision checks read only
the residents in their scope. The installed perception roster supplies membership tests.

## Measuring an act

`pnpm run measure:step` times, in the Workers runtime, a change of weather with a one-minute step after
it, and a night of eight hours in one step, in Wickerfold, Tallowmere and the five-thing fixture
world. It keeps its journal in memory, takes about 15 seconds, and holds nothing to a time.

`pnpm run measure:act` times acts, and a visitor's look, through a place owner's journal on PostgreSQL, at 128, 1,280, 12,800
and 50,000 things, with the others in other places and all in the act's own place. It prints a Markdown
table of median milliseconds: the look for due work, the kernel, PostgreSQL and the rest. It takes one to
two minutes, needs PostgreSQL on the machine as the database tests do, and holds no act to a time.

## Quiet intervals

At load and on each row change or rollback, the live owner indexes living decision
owners, encounter sites, birth dates by kind and stage, and bounds on needs and health.
A lazy advance checks these bounds against the supplied policy even on its first call
or after a visitor turn. A replacement queue is checked against the living ids. A quiet
step reads the header. A due inspection or drop names its participants and goods
without bringing the whole room into the step.

A completed full advance also predicts continuous thresholds, including movement,
until the first deadline. The prediction expires when its inputs change. If the
bounds cannot exclude a crossing, a decision falls due, or other systems such as
ecology need settlement, the executor uses the ordinary timed place. Both paths
reserve finalization for all living actors. A stopped call needs the full queue
for continuation identity.
