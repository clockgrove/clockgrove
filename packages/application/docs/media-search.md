# Searching brought media

`searchVisitorMedia` accepts words, a fresh guest view reader and a world-scoped
ranker. Bind both operations to the same authorized world, timeline and guest.
The reader returns null after departure. Read again from current state after
each ranking call, including on a repeat request. Never cache the answer.

The kernel lists brought things in sight, discovered or not. Search needs light
to see even a playable recording. Default to the guest's room. Only an author
setting opens every enterable room. Send all eligible object ids through 256,
then the distinct rooms containing them. Room data may lag a move. The world
intersects each page and all previous hits with initial and current visibility.
Only current object metadata and a recording's matched interval in milliseconds
can accompany a match. The ranker supplies no guest-facing text, counts or errors.

Return up to ten possibilities in rank order. Follow cursors for up to 26 pages
of ten so a stale first window of 256 hits cannot exhaust the search by itself.
A longer run of stale hits may leave fewer results.

[word-budget]: # (210)
