// Keep one bounded, process-local read. Never cache a rejection or a result
// for another revision. Mutations and exports still read the database directly.
export function revisionRead(load, { ttlMs = 60000, now = Date.now } = {}) {
  let entry;
  return (key, ...args) => {
    if (entry?.key === key && (!entry.expires || now() < entry.expires)) return entry.value;
    const current = { key, expires: 0 };
    current.value = Promise.resolve().then(() => load(...args)).then(
      value => {
        current.expires = now() + ttlMs;
        return value;
      },
      error => {
        if (entry === current) entry = undefined;
        throw error;
      }
    );
    entry = current;
    return current.value;
  };
}
