# Stances

An author says how a character treats each subject it knows about: tell it, keep it, dodge with
something true, or lie. Rules pick the stance and the line; no model decides to lie or words a lie.
Only the character's own words can be false. What the world shows a player never is. The rules are in
`packages/domain/src/stances.ts` and the act is in `src/world/stances.ts`.

## What a pack declares

`stances` in the world behaviour policy holds `schemaVersion: 1`, `subjects` and `characters`.

| Field of a subject | Meaning |
| --- | --- |
| `id` | the subject's name in the pack |
| `undo` | optional `"kept"` keeps the subject closed after a false claim is taken back in a private world. The undo reply names it by its first `asked` wording. |
| `asked` | wordings that raise it, such as `"the gate"` |
| `facts` | what is so about it: each fact has two or more ways to put it, its `claims` |
| `about` | optional things and places whose memories the character holds back while it does not tell |

A claim has an `id`, what it `says` in plain words, and the wordings by which it is `heard`. Exactly
one claim of a fact is `true: true`.

A character has an `actorId`, the claims it `believes` at the start, its `subjects`, and an optional
`closed` line. Each subject names a `subject`, a `stance`, and the author's lines:

| Stance | Its own fields |
| --- | --- |
| `tell` | none |
| `keep` | `line`, `ends` |
| `dodge` | `line`, `ends` |
| `lie` | `line`, `ends`, and `claim`: the one false claim it makes |

Each line is an object: what it `says`, and `claims`, the IDs of every claim it makes, or `[]` for
none. A lie's `line` lists its one `claim`. The author answers for a line saying what it declares:
nothing reads its words.

Every stance also has `tell`, said once the character tells, and `closed`, said when the subject is
closed. A character tells a subject it has no stance for and has a belief on: its line is what the
claims it believes `say`, and its `closed` line, or a plain one, serves when the subject is closed. A
subject it has no belief on is ordinary talk.

## What a message says

With models on, Talk asks the decision model once about the masked message. It sees only
example wordings and claim texts alongside the message. Each subject has a yes/no question
(raised at probability 0.5 or above). Each fact offers its claims and “none”. A stated claim
raises its subject too. Questions, denials and doubts alone state nothing. Rules check the
whole answer against the menu, then keep subjects the character can answer in policy order.
An empty match means ordinary talk. The turn fiber keeps the result for retries.

Without a route, budget or valid answer, Talk uses authored wording as the simulator does.
A message raises a subject when it holds one of the subject's wordings or its claims' wordings.
Case and punctuation do not matter. It makes a claim when it uses that claim's wording, outside a
question, unless a "not", "without" or the like comes before it in the same clause. "And", "but" and "because"
end a clause, and "no doubt" or "nobody knows" denies nothing. The last claim about a fact
counts. All a message says is heard; the reply speaks to the first raised subject. Other wordings raise nothing, and the character talks as it always
does. A right guess is as good as knowledge.

## What the character answers

1. A true claim ends the stance if `ends.heard` is `"any"` or names it. It ends for that subject
   only, for everyone who asks.
2. A true claim about a closed subject opens it, whatever else was said with it.
3. A false claim, told to a character that believes the true one, closes the subject. The character
   gives its `closed` line. Its own lie, told back to it, counts too.
4. Otherwise it gives its `tell` line if the stance is `tell` or has ended, and its `line` if not.

A subject closes to whoever spoke and to everyone playing an open [game](../../domain/docs/games.md)
with them. In a private world it closes to everyone. A falsehood said again in wider company closes it
to them too. Any of them may bring the truth and open it for all. No closing lapses: a world keeps up
to 64 records for each character and subject, and past that they merge, so one person's truth may
open it for others. Where none can merge, the subject closes to everyone.

## The record

`social.answer` runs as the character under the world's system principal; a client may not send it.
Its ID comes from the conversation and the message, so a retry gives the same answer. It writes one
`social.answered` event, which holds for each subject:

- `said`, the line and the claims it declares, beside `believed`, what the character believes of the
  subject and of anything else the line speaks of;
- `stance`, what the pack declares, and `gave`, what the character did, which may be `closed`;
- `reason`: `declared`, `undeclared`, `heard-true` or `heard-false`, with the claim heard;
- `ends`, `closes` or `opens`, when the answer changed something.

The event’s `hearing` applies to every heard claim. Its `source` is `wording` or `model`, with the
route’s model name for a model match.

`unanswered` holds what it heard of subjects the reply left out. It never holds the player's own words. Command results and `why` say only who answered. The journal
keeps the event whole.

## Talk

Talk gives one prepared line, with or without a model. If the character already gave that line
in the player's visible conversation window, a follow-up question takes the ordinary Talk path.
A closed subject still gets its closed line. A subject whose current line is new takes
precedence over a follow-up. A repeat request names a subject or refers to the immediately
preceding reply. The same hearing call reads repeat intent when available. Claims still go to the world. While
a character keeps, dodges or lies, its memories about the subject's `about` reach no prompt, and it
does not say that it holds something back. When a crisis referral is the reply, the character hears the
message and says nothing, and the record says so. The simulator's questions follow the same rules.

## What the pack check refuses

A pack is refused, with the path at fault, when:

- a line has no `claims`, or declares one the character does not believe at the start; only a lie's
  `line` may, and it declares its `claim` alone;
- a dodge declares a claim that is false, even one the character believes;
- a lie's `claim` is true, is believed, or is about a fact the character has no belief on;
- a stance other than `tell` has no `ends`, or `ends` names a claim that is not true;
- it names a person, thing, subject or claim that is not there.

The check compares only what is declared. Whether a line's words say more, less or the opposite is the
author's to get right.
