# Visitor anchors

The application accepts `visitor.join` with `{schemaVersion: 1}` and `visitor.move` with
`{schemaVersion: 1, exit: string}` under the authenticated person's world-command grant.
Trusted composition supplies the installed visitor policy and its pack content hash.
The world's live partition remains the journal route, independent of the visitor entry space. The anchor can change without a physical avatar,
a partition migration or a change to the kernel revision.

After receipt lookup the journal checks the live membership and persona under lock, then reads
the most recent `VisitorTransition` for that principal, membership and persona in the partition.
Each accepted change records the kernel's join or move fact with the command's attribution
and authority decision. Resuming commits an eventless receipt. An unknown exit or a policy
denial records a rejected receipt with a reason and leaves the anchor untouched.
`replayVisitorAnchor` folds that same scoped history through an inclusive partition sequence.
It checks payload hashes and continuity without consulting today's exit map.
