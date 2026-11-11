// Independent tests can persist together; events for one logical test retain
// their input order so simultaneous results cannot race each other.
export async function persistConnectorEventGroups(entries, persist, concurrency = 4) {
  const grouped = new Map();
  entries.forEach((entry, index) => {
    const key = entry.knownTestId || entry.testRunId || `unmatched:${index}`;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(entry);
  });
  const groups = [...grouped.values()];
  let next = 0;
  let failure;
  async function worker() {
    while (!failure && next < groups.length) {
      const group = groups[next++];
      for (const entry of group) {
        if (failure) return;
        try {
          await persist(entry);
        } catch (error) {
          failure = error;
          return;
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(groups.length, Math.max(1, concurrency)) }, worker));
  if (failure) throw failure;
}
