// Each decision belongs to the player. Every successor of that decision must be
// winnable, even if the same successor occurs for several different results.
export function playOutcomes() {
  const incoming = new Map<number, { from: number; remaining: number }[]>();
  function choice(from: number, successors: number[]) {
    const group = { from, remaining: successors.length };
    for (const to of successors) {
      const list = incoming.get(to) ?? [];
      list.push(group);
      incoming.set(to, list);
    }
  }
  function forced(visits: readonly { won: boolean }[], complete: boolean) {
    const won = new Set<number>();
    for (const [i, v] of visits.entries()) if (v.won) won.add(i);
    // Least fixed point: a cycle that can always be prolonged cannot force a win.
    for (const to of won)
      for (const group of incoming.get(to) ?? []) if (--group.remaining === 0) won.add(group.from);
    return (index: number) => (won.has(index) ? true : complete ? false : null);
  }
  return { choice, forced };
}
