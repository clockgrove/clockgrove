# Allowed media

Optional `allowedMedia` lists the media kinds the world allows visitors, each at most once:
`picture`, `ambient_sound`, `voice`, `comic_strip`, `gazette` and `video`. Absent, the world allows
none.

```json
"allowedMedia": ["picture", "ambient_sound"]
```

The list grants nothing by itself. A game grants kinds per visitor through its token, `guestMedia`
grants them to [guests](guests.md), and a grant never widens the list ([settings](../../../../docs/protocols/settings.md)).
