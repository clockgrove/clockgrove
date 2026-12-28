# Names in sentences

- Each space and entity may say how its name reads in a sentence. Add `"proper": true` when
  the name reads as is, with no article. Add `"article"` with the article a sentence puts
  before the name, such as `"a"` or `"some"` for some water. Never declare both. A name that
  declares neither carries nothing extra. Looks carry the declaration beside the name, including known destinations. Witnesses use it when naming what they saw.

A character whose name is proper:

```json
{ "id": "beacon.keeper", "name": "Marta", "proper": true, "description": "The keeper." }
```

A thing whose name takes an article:

```json
{ "id": "beacon.lantern", "name": "lantern", "article": "a", "description": "A brass lantern." }
```
