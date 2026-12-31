# Delivery agreements

A place keeps its open offers and accepted deliveries in `WorldState.deliveries`, sorted by id.
The list is absent when empty. It shares the order count limit because the clock scans both
lists and can spend one event per due record. The journal retains the outcomes.

- Either party may offer. The other may accept or decline, and the proposer may withdraw.
  An offer lapses at the deadline without an obligation. Only the creditor may release an
  accepted delivery, strictly before the deadline.
- The terms name the debtor and creditor by holder, a whole object or a quantity of a kind,
  and optionally a receiving store and goods in return. The caller must resolve the store
  and commit any immediate exchange in the same act as acceptance. The domain operations
  calculate the change of obligations alone and never move goods.
- Credit only a completed movement from the debtor to the creditor or the agreed store.
  A split does not transfer the named source. One movement counts once, earliest deadline
  first with id as tie breaker, even when a whole object also carries units of a kind.
- The next wake is the deadline for offers. Acceptance schedules a warning for the final
  quarter of the term, rounded up to a millisecond and capped at one simulation hour.
  This gives short terms a warning too and keeps long ones from warning days ahead.
  After the warning the next wake is the deadline. Any balance left then breaks the promise.
  The clock journals each wake as `delivery.due` before other work at that instant.

Free words and scheduled walks remain in `WorldState.promises`.
