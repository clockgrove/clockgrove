# Bringing photographs and recordings

Optional `bringing` says what visitors may bring into the world. Absent, they bring nothing and
the world behaves as before. `level` is required: `off` brings nothing, `words` describes the file
and then deletes it, and `full` keeps it. `search` is `room` (the default) or `world`, and sets how
far a search reaches.

`photograph` and `recording` each name what the file becomes here (`becomes`, at most 80
characters), whether it `needsLight` (photograph) or `needsPlayer` (recording), how many one visitor
may bring (`perVisitor`) and how many the world takes in all (`worldTotal`). Both counts are
positive integers and `perVisitor` is at most `worldTotal`. Neither kind is the default. With
`needsPlayer`, name at least one [medium's `playerId`](found-media.md): any such thing plays a brought
recording, and in a world without one nothing does.

Optional `filters` turns on `violence`, `hate` and `badLanguage` with an editable list of `words`,
each listed once ignoring case. All are off by default. They add to the fixed checks
`sexual_minors` and `personal_details`, which always run and cannot be named, turned off or
replaced. The world signs them into each request that passes a file to the media desk, so the word list takes
at most 2,048 bytes as JSON: room for it in the desk's 4,096-character token. The deployment can only lower the
level and the counts
([Settings](../../../../docs/protocols/settings.md)).

Pack validation refuses with `INVALID_POLICY`, naming the field, a `level` of `off` with a kind or a
filter, a `words` or `full` level with neither kind, and a key of the other kind, such as
`needsPlayer` on a photograph.

```json
{
  "bringing": {
    "level": "full",
    "search": "world",
    "photograph": { "becomes": "a print", "needsLight": true, "perVisitor": 3, "worldTotal": 40 },
    "recording": { "becomes": "a cassette", "needsPlayer": true, "perVisitor": 1, "worldTotal": 12 },
    "filters": { "violence": true, "hate": true, "badLanguage": { "words": ["blast", "drat"] } }
  }
}
```
