# Stances

An author says how a character treats each subject it knows about: tell it, keep it, dodge with
something true, or lie. Rules pick the stance and the line; no model decides to lie or words a lie.
Only the character's own words can be false. What the world shows a player never is. The rules are in
`packages/domain/src/stances.ts` and the act is in `src/world/stances.ts`.

[word-budget]: # (75)

## What a pack declares

`stances` in the world behaviour policy holds `schemaVersion: 1`, `subjects` and `characters`.

| Field of a subject | Meaning |
| --- | --- |
| `id` | the subject's name in the pack |
| `asked` | wordings that raise it, such as `"the gate"` |
| `facts` | what is so about it: each fact has two or more ways to put it, its `claims` |
| `about` | optional things and places whose memories the character holds back while it does not tell |

A claim has an `id`, what it `says` in plain words, and the wordings by which it is `heard`. Exactly
one claim of a fact is `true: true`.

A character has an `actorId`, the claims it `believes` at the start, and its `subjects`. Each names a
`subject`, a `stance`, and the author's lines:

| Stance | Its own fields |
| --- | --- |
| `tell` | none |
| `keep` | `line`, `ends` |
| `dodge` | `line`, `ends`, and `states`: the true claims the line makes |
| `lie` | `line`, `ends`, and `claim`: the one false claim it makes |

Every stance also has `tell`, said once the character tells, and `closed`, said when the subject is
closed. A subject a character has no stance for is ordinary talk.

[word-budget]: # (235)

## What a message says

A message raises a subject when it holds one of the subject's wordings or its claims' wordings.
Case and punctuation do not matter. It makes a claim when it uses that claim's wording, outside a
question, in a clause with no "not" or other denial. The last claim about a fact counts. One message
raises at most four subjects, answered in the order named. Other wordings raise nothing, and the
character talks as it always does. A right guess is as good as knowledge.

[word-budget]: # (95)

## What the character answers

1. A true claim ends the stance if `ends.heard` is `"any"` or names it. It ends for that subject
   only, for everyone who asks.
2. A true claim about a closed subject opens it, whatever else was said with it.
3. A false claim, told to a character that believes the true one, closes the subject. The character
   gives its `closed` line. Its own lie, told back to it, counts too.
4. Otherwise it gives its `tell` line if the stance is `tell` or has ended, and its `line` if not.

A subject closes to whoever spoke and to everyone playing an open [game](../../domain/docs/games.md)
with them. In a private world it closes to everyone. Any of them may bring the truth and open it for
all. A world keeps its latest 1,024 closed subjects; an older one opens again.

[word-budget]: # (150)

## The record

`social.answer` runs as the character under the world's system principal; a client may not send it.
Its ID comes from the conversation and the message, so a retry gives the same answer. It writes one
`social.answered` event, which holds for each subject:

- `said`, the line and the claims it makes, beside `believed`, the claims the character believes;
- `stance`, what the pack declares, and `gave`, what the character did, which may be `closed`;
- `reason`: `declared`, `heard-true` or `heard-false`, with the claim heard;
- `ends`, `closes` or `opens`, when the answer changed something.

It never holds the player's own words. Command results and `why` say only who answered. The journal
keeps the event whole.

[word-budget]: # (125)

## Talk

Talk answers a message that raises a subject with the author's lines, with or without a model. While
a character keeps, dodges or lies, its memories about the subject's `about` reach no prompt, and it
does not say that it holds something back. The simulator's questions follow the same rules.

[word-budget]: # (60)

## What the pack check refuses

A pack is refused, with the path at fault, when:

- a dodge states something the character does not believe at the start, or that is false;
- a line makes a claim the character does not believe, other than a lie's own `claim`;
- a lie's `claim` is true, is believed, or is about a fact the character has no belief on;
- a stance other than `tell` has no `ends`, or `ends` names a claim that is not true;
- it names a person, thing, subject or claim that is not there.

The check reads a line by the same wordings as a message. It cannot see a claim worded another way.

[word-budget]: # (130)
