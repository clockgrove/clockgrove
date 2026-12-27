# Game subjects

What an author can write under a pack's `game` is a file per subject, so two features that each add
one merge side by side. A subject is one field: `knowHow` is `src/game/subjects/know-how.ts`. Its
file holds its type, its limits, its parsing and its refusals. What the fields mean to an author is
in the [visitor policy](visitor-policy/single-player-game.md).

[word-budget]: # (60)

## Where things are

| File | What it holds |
| --- | --- |
| `src/game/subjects/<subject>.ts` | One subject |
| `src/game/subjects.ts` | The list: one line per subject, sorted by the formatter |
| `src/game/subject.ts` | What a subject is, and what it can ask of the game being read |
| `src/game/acts.ts` | The acts and events a rule can name |
| `src/game/parsing.ts` | Parsing that several subjects share |
| `src/game.ts` | Puts the subjects together, and names none of them |

[word-budget]: # (88)

## Adding a subject

1. Write its file. It adds its field to `PrivateGameRules` and exports a `GameSubject` of the
   field's name. `rain.ts` is a short one to copy.
2. Add its line to `src/game/subjects.ts`. The compiler refuses a subject that is not listed.
3. Export its public types from `src/index.ts`, in a statement of its own.
4. Run `pnpm format`, which sorts both.

A subject reads another with `game.read("points")`, and a rule about another subject goes in
`settle`. Fields belong to ordinary games unless `kinds` says otherwise.

[word-budget]: # (88)

## Which fault is reported

An author with several faults hears the first one found. `order` says when a subject is read; a new
subject leaves it out and is read after those that have one, by name.

[word-budget]: # (38)

## What the check refuses

`scripts/check-game-subjects.mjs`, part of `pnpm check`, refuses a list that differs from the
directory, a file that declares any field but its own, and a rule in `game.ts`: a subject's name, a
limit, a message, a `throw`, or an import that a rule would need.

[word-budget]: # (56)
