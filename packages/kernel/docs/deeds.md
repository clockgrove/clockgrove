# Deeds and regard

What a character believes someone did, how sure it is, who told it, and what it makes of them are
held one way: as [beliefs](beliefs.md) in its private `BeliefRevised` records. There
is no other store.

## What a deed is

`deedOfEvent` reads each committed event, [acts on beliefs](belief-acts.md) too, against the state
it met. A doer and an owner are characters: they have needs or a conversation mode. A visitor is a
person too, named by persona ID. What a character does when
asked is its own deed.

| Kind | What was done |
| --- | --- |
| `took` | ate, drained, carried off or handed on what is another's |
| `forced` | opened with a tool what is another's, or broke its fastening under an installed deed policy |
| `broke` | broke or did away with what is another's |
| `shoved` | laid hands on a person |
| `gave` | gave something to, fed or bandaged another, even with theirs |
| `returned` | put another's thing back with that other |

A joined visitor can send `visitor.shove` with the visible resident’s `characterId`. This records
a bare-handed `visitor.use` with `use: "shove"`. It leaves everyone in place and unharmed.
The usual senses and deed policy apply. A pack can react to the perception or set a duration.

[Ownership](../../domain/docs/ownership.md) follows the whole for each part. Loose unowned things,
one's own things and settled trades make [no deed](visitor-acts.md). Putting another's thing into
a bag one carries is taking it, unless one already carried it. A carried thing set down in its
owner's room counts as returned, including into an unowned container left there. The asker takes
a joint load. The bearer who sets it down gets credit for its return.

What goes along inside a moved thing, or is used up with another to
[make something](../../domain/docs/amounts.md), is a deed of its own whose ID also hashes the
thing's, seen only clearly, and not in a visitor's shut container. Dividing an amount is no deed.
`part` marks some of a thing, the rest still there; `allowed`, that the owner had said yes, so regard does not move. A doer believes nothing of its own deed.

## The belief

The proposition is `{subject: deed ID, relation: kind, object: holder}`. The ID, `deed:` and a hash
of the world and the event that did it (`deedIdOf`), lets everyone mean the same deed. The `deed`
member holds only what the holder knows:

- `at`, `placeId`, `thingId`, `part`, `ownerId`, `allowed`, and `atRevision`, which orders deeds of one time;
- `heard`: where the hearer stood, how many exits off it was, and which way it came from;
- `source` (`seen`, `heard`, `told`, `trace`), `tellerId` exactly when told, and `since`;
- `doer`: a `personId`, a `height` or both, with a confidence, source, teller and time of its own;
- `details`: the same four for each of `thingId`, `ownerId`, `placeId` and `heard` that is known
  otherwise than the deed is.

The belief's own `confidence` is how sure the holder is that it happened. `deedWords` says a part's source, teller and confidence when
any of them is not the deed's. Reduced sight can tell a visitor’s declared height without revealing a face.

| Perceived | Believed |
| --- | --- |
| seen in full | everything, and who |
| seen, the doer elsewhere | all but who |
| seen, the thing or receiver elsewhere | nothing |
| seen in reduced detail | the kind, place, time and visible height |
| heard in the same room | the kind and place of a `forced`, `broke` or `shoved`; one shoved knows it was itself |
| heard from the next room | that something was forced or broken, and which way |

A sound never tells who, and neither the perception nor the episode of a deed sensed by sound, smell
or touch names anyone but the observer. No sense but sight and hearing gives a belief. In the dark
a visitor's act is only heard.

What is learned later joins what is held. Surer evidence replaces the confidence and source. Of each
fact the surer account stands and keeps its own source, and an owner goes with the thing it was said
of, and a sound counts only if surer than any place held; a person replaces a height, and a height nobody. Of two people, the surer wins. A deed believed
is never undone by a doubt. What repairs it is another deed.

## Telling

[`social.tell`](tell.md) carries a deed: `subjectId` is its ID, `relation` its kind, and `deed` what
is said of it. `tellOfDeed` builds that from a belief. It may be false. The listener holds both the
deed and its doer no surer than `floor(min(testimonyConfidence, the teller's own confidence) × trust
/ 10000)`, under the teller's name, and each fact the teller repeats no surer than the teller's own.
Word worth 0, or not perceived in full, changes nothing. A teller that holds no such belief is as
convincing as an honest one.

## Regard

`regardFor` works out trust, affection, familiarity and fear toward a person at a moment: the stored
[relationships](relationships.md), decayed to then, moved by each deed the holder believes that
person did. Nothing is stored, so a corrected belief corrects the regard.

An authored kindness (a supplied regard rule with nonnegative trust and nonpositive fear) counts
once at full weight when the holder identifies the doer with positive confidence. Better evidence
revises that same belief. Defaults and wrongs weigh `weight × min(confidence, doer confidence) / 10000`.
Both fade evenly over `fadesOverMs` from the first identification. `null` holds for good.

`distrust` is how far deeds have lowered trust. `response` is the first that applies, and
`welcome` for one who has done the holder no wrong it knows of:

| Response | When |
| --- | --- |
| `avoid` | fear is at least `avoidAtFear` |
| `refuse` | distrust is at least `refuseAtDistrust` |
| `question` | distrust is at least `questionAtDistrust` |

An actor that keeps no relationships welcomes everyone.

## Answers and choices

- An `ask` or in-page `talk` naming who speaks (`from`) is met by `response`, and the character
  says what it believes they did, with [its source](../../../docs/protocols/answer-grounding.md#how-a-speaker-knows), less what its disclosure policy withholds.
- Hosted talk gives the model recalled beliefs, and says who is speaking when one is about them.
  Aloud, the resident [answers by its regard](../../../docs/protocols/guest-talk.md), models on or off.
- `learnedCognition` treats a thing its actor believes taken or broken whole as `contradicted`, so a
  hungry character looks elsewhere, until it sees the thing returned or meets it. Being told
  its use does not undo it.

## Delivery promises

The second assent records who heard the agreement in full. The two parties and those
witnesses learn its outcome even after moving away. Someone who sees a later gift can
know about the gift without knowing it kept a promise. Others can learn by ordinary telling.

Each agreement or ending has a separate deed id, including when one gift settles several
promises. The debtor makes the promise and keeps or breaks it. The creditor grants a
release. The deed names the other party and the object or kind of goods. Its confidence
uses the policy for heard news. By default, keeping one's word earns the trust of a return
and breaking it costs the trust of a property wrong. Both fade over the same week.

## The policy resource

A pack may install one `clockgrove.deed-policy` (`schemaVersion` 1). Every other member is optional:

| Member | Meaning | Default |
| --- | --- | --- |
| `confidence` | `{seen, heard}`, a witness's confidence | 9000, 9000 |
| `regard` | by kind: `trust`, `affection`, `familiarity`, `fear` (−10000 to 10000) and `fadesOverMs` | below |
| `responses` | `questionAtDistrust`, `refuseAtDistrust`, `avoidAtFear` | 1, 5000, 5000 |

| Kind | Trust | Affection | Fear |
| --- | --- | --- | --- |
| `took`, `forced`, `broke` | −6667 | 0 | 0 |
| `shoved` | −6667 | 0 | 6667 |
| `gave` | 2500 | 2500 | −2500 |
| `returned` | 2500 | 0 | −2500 |
| `promised`, `released` | 0 | 0 | 0 |
| `kept` | 2500 | 0 | 0 |
| `defaulted` | −6667 | 0 | 0 |

The defaults for word of deeds are as follows.

- 9000: its certainty of what is seen or heard.
- 6667: its two thirds of a harm's certainty. One theft seen (6000) refuses, and one told by a
  stranger (2500) questions.
- 2500: what one good turn gives back there.
- 5000: the fear or distrust at which its characters act. Any distrust above 0 questions.
- A week, 604800000 ms. The default
  relationship policy decays weekly too.

## Encounter choices

In a deed policy, `encounters` enables any subset of these independent choices.
`deedChoices` proposes them from current evidence. The application checks and executes them.

- **Tell** shares the holder’s account with a listener it trusts at least 5000.
- **Forgive** sets aside wrongs preceding a known kindness by the same person
  (positive trust weight without added fear). Compare deed times, then known
  revisions on a tie. Its bonus fades normally. Forgiven deeds remain tellable.
- **Fetch** at `avoidAtFear` calls for help over a wrong. The caller chooses the
  resident they trust most, breaking ties by smaller actor ID. Only the caller’s
  current trust counts. It must be authored or learned and reach at least 5000,
  the same threshold as Tell. Default stranger trust alone does not qualify.
  Only a free resident who recognizes the voice and can walk the exit can answer.
  Agreed help and open conversations take priority. One arrival suffices.
  If the caller still fears a pre-arrival wrong at command start,
  the respondent pauses rounds, searches and routines and declines competing
  summons, orders and requests to go. Death or separation ends attendance
  even within a single advance.
- **Guard** protects property taken, forced or broken even by an unnamed doer.
  It lasts while that belief stands, regardless of forgiveness or fading distrust.
  Permission rules it out.
- **Warn** at `refuseAtDistrust` replaces telling with a warning about the wrong,
  regardless of listener trust.

Speech respects promises of silence. Trust floors follow the reference game.
Choices use simulation time.

## Guarded pickups

A guard can stop visitors and residents taking the guard’s belongings only
when the guard sees the act. Reduced sight suffices. This includes using up
amounts, standing work and taking or swapping on a round. Owners and those
they have allowed can handle their belongings. Refusals reveal no belief or source.

The command reads evidence under the partition lock, independently of scheduled
decisions. Guarding begins after the owner remembers a wrong against their
property, so it cannot prevent the original theft.

## Requests for help

With a deed policy, a resident answering `visitor.ask` can decline before acting.
On recognizing the asker, they say they distrust them at `refuseAtDistrust`,
even if also afraid. Otherwise they avoid out of fear or ask about their strongest
wrong at `questionAtDistrust`. A visible public height matching a faceless harm
can prompt the same question, never distrust. Hearing alone identifies nobody.
A question leaves the request undone. The receipt keeps the words private.

Authors may supply either or both lines on the deed policy, for example
`"lines": {"refuse": "No, I cannot trust you.", "question": "Was that you earlier?"}`.
Omitted questions refer to the kind of deed without naming anyone.

## Asking for discretion

A visitor can ask a visible resident here to keep quiet about the visitor's own
persona. Use `visitor.ask` with `characterId` and `action: {kind: "quiet"}`, or
`play_act.action.kind: "ask"` with `act: "quiet"`. The resident must learn and use relationships
in a world with tell or warn enabled.

The decision uses the most recent deeds attributed to that persona, up to the
ordinary learned decision limit per resident. The resident agrees on a welcome and declines otherwise. The answer reveals no
evidence. A `visitor.quiet` fact records agreement for the attributed persona
on the resident. An agreement stands even if regard later changes. Player conversations
withhold deeds attributed to that persona and their handling episodes.

## Living meetings

After a successful physical step, residents can act on the deeds they held at
its start. The command reads the most recent deeds up to the learned decision
limit per learner. A frightened resident calls for help. A trusted neighbor
who recognizes the call can come through an open exit by `character.go`.

Residents together then use `social.tell` for reports and warnings. Ordinary
range and perception checks apply. A listener is told only what would change
its belief, such as who did a deed it merely heard. New testimony can travel
further on a later step.

With Warn, a resident who sees a visitor other than the culprit also says one
line aloud by `character.call`, such as "Ada took the hammer. Watch them."
Everyone in earshot hears it. It uses the name the visitor chose, says "I was
told that" when someone else named the culprit, and calls a thing nobody can
name "something". The resident's `warned` entry holds the latest such wrong of
each culprit, so none is repeated. An older wrong learned later stays unsaid.

## Reading force marks

With a deed policy, a resident arriving by `character.go` can notice a broken
fastening in full sight. So does one already in a dark room when a lamp lights
it, whether lit there or carried in. It suspects force at two thirds of sight confidence.
The belief dates from discovery and refers to the original event. A visible
fresh trail suggests height, even as the resident's own steps replace it.
Neither clue identifies a person.

## Forced doors

Breaking an exit fastening counts against the claimant of its declared space,
from either side. Co-owners can open their own door. Where there is no claim,
each resident whose `manner.home` names the space counts as an owner. In clear
sight a witness learns one deed per resident. The first resident in ID order
uses the deed ID of the event, and each further deed also hashes the resident
ID. Sound alone reveals a single break-in. Witnesses perceive the act where
the breaker stood. No object ownership or remote notice follows from home.
