// Only content records participate in LRU ordering. A wire alias always
// expires with its content, and both count against the same byte budget.
export function createImageCache(budget) {
  const cache = new Map();
  const wireCache = new Map();
  let cacheBytes = 0;
  let cachePayloadBytes = 0;

  // Count strings at their UTF-16 upper bound, plus conservative fixed charges
  // for the result object and each Map/Set index. This is a cache admission
  // budget, not a claim to measure V8 or libvips process RSS exactly.
  const entryOverhead = 256;
  const aliasOverhead = 128;
  const aliasCost = (key) => key.length * 2 + aliasOverhead;

  function touch(record) {
    if (record) {
      cache.delete(record.key);
      cache.set(record.key, record);
    }
    return record?.value;
  }

  function evict(record) {
    cache.delete(record.key);
    for (const key of record.wireKeys) wireCache.delete(key);
    cacheBytes -= record.cost;
    cachePayloadBytes -= record.payloadCost;
  }

  function makeRoom(cost, preserve) {
    let evictions = 0;
    for (const record of cache.values()) {
      if (cacheBytes + cost <= budget) break;
      if (record === preserve) continue;
      evict(record);
      evictions += 1;
    }
    return evictions;
  }

  function put(key, value, wireKey) {
    if (!budget) return 0;
    const current = cache.get(key);
    if (current) {
      if (current.wireKeys.has(wireKey)) return 0;
      const extra = aliasCost(wireKey);
      if (current.cost + extra > budget) return 0;
      const evictions = makeRoom(extra, current);
      current.wireKeys.add(wireKey);
      current.cost += extra;
      wireCache.set(wireKey, current);
      cacheBytes += extra;
      return evictions;
    }
    const payloadCost = (value.dataUrl?.length ?? 0) * 2;
    const cost = payloadCost + key.length * 2 + entryOverhead + aliasCost(wireKey);
    if (cost > budget) return 0;
    const evictions = makeRoom(cost);
    const record = { key, value, cost, payloadCost, wireKeys: new Set([wireKey]) };
    cache.set(key, record);
    wireCache.set(wireKey, record);
    cacheBytes += cost;
    cachePayloadBytes += payloadCost;
    return evictions;
  }

  return {
    byWire: key => touch(wireCache.get(key)),
    byContent: key => touch(cache.get(key)),
    put,
    stats() {
      return {
        cacheEntries: cache.size,
        cacheAliases: wireCache.size,
        cacheBytes,
        cachePayloadBytes,
        cacheIndexBytes: cacheBytes - cachePayloadBytes,
      };
    },
    clear() {
      cache.clear();
      wireCache.clear();
      cacheBytes = 0;
      cachePayloadBytes = 0;
    },
  };
}
