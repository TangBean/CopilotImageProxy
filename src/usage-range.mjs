import { Worker } from 'node:worker_threads';
import { resolveUsageDatabasePath } from './usage-db-path.mjs';
import { executeUsageQuery } from './usage-sqlite.mjs';
import { UsageRangeError } from './usage-response.mjs';

const DAY_MS = 86400000;

function invalid(message) {
  return new UsageRangeError(400, 'invalid_request_error', message);
}

export function parseRelativeDayPeriod(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw invalid('period must be a named period, -Nd or -Nday.');
  const match = /^-([1-9]\d*)[ _]?(?:d|day)$/i.exec(value);
  if (match?.[0] === value && Number.isSafeInteger(Number(match[1]))) return `-${match[1]}day`;
  if (/^\s*-/.test(value)) throw invalid('Relative-day period must be -Nd or -Nday, with a positive safe integer, no leading zeros and one optional space or underscore before the suffix.');
  return null;
}

function offsetMinutes(value) {
  if (value === 'Z') return 0;
  const match = typeof value === 'string' && /^([+-])(\d{2}):?(\d{2})$/.exec(value);
  if (!match || match[0] !== value || Number(match[2]) > 14 || Number(match[3]) > 59 ||
      (Number(match[2]) === 14 && Number(match[3]) !== 0)) {
    throw invalid('Timezone must be Z or a UTC offset between -14:00 and +14:00.');
  }
  return (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]));
}

export function resolveRelativeDayRange(period, timezone, clock = Date.now) {
  const canonical = parseRelativeDayPeriod(period);
  if (canonical === null) return null;
  const now = clock();
  const offsetMs = offsetMinutes(timezone) * 60000;
  if (!Number.isFinite(now) || !Number.isFinite(new Date(now).getTime())) throw invalid('Current time is invalid.');
  const days = Number(canonical.slice(1, -3));
  const today = Math.floor((now + offsetMs) / DAY_MS);
  if (days > today) throw invalid('Relative-day target date must be on or after 1970-01-01 in usageTimezone.');
  const localStartMs = (today - days) * DAY_MS;
  const startMs = localStartMs - offsetMs;
  const endMs = startMs + DAY_MS;
  if (![localStartMs, startMs, endMs].every((value) => Number.isFinite(new Date(value).getTime()))) {
    throw invalid('Relative-day range is outside the supported date range.');
  }
  const date = new Date(localStartMs).toISOString().split('T')[0];
  return { startMs, endMs, date, displayLabel: `${date} (-${days} Day)` };
}

export function getUsagePeriod(params) {
  if (params.has('from') || params.has('to')) throw invalid('from and to are not supported. Use period=-Nd or period=-Nday.');
  if (params.getAll('period').length > 1) throw invalid('period must be specified at most once.');
  return params.get('period');
}

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function usageEndpoint(pathname) {
  const match = /^(\/admin)?\/token-usage(?:\/(daily|events|sessions|traces|hourly))?$/.exec(pathname);
  return match && { admin: Boolean(match[1]), kind: match[2] ?? 'summary' };
}

// Consume only the filters that this query can apply. Leftovers would silently
// broaden the result if a future Console added another filter.
function usageQuery({ admin, kind }, params) {
  const remaining = new URLSearchParams(params);
  function take(name) {
    const values = remaining.getAll(name);
    if (values.length > 1) throw invalid('Unsupported or repeated local usage filter.');
    remaining.delete(name);
    return values[0];
  }
  take('period');
  const query = { admin, kind };
  if (admin) {
    const key = take('api_key_id');
    if (key !== undefined) query.apiKeyId = key === '__unattributed__' ? null : key;
  }
  if (admin && kind !== 'traces') {
    const provider = take('upstream_provider');
    const name = take('upstream_credential');
    if (provider !== undefined || name !== undefined) {
      if (!provider || !name || provider.includes('\0') || name.includes('\0')) {
        throw invalid('upstream_provider and upstream_credential must be supplied together with non-empty values.');
      }
      query.credential = { provider, name };
    }
  }
  if (kind === 'traces') {
    const traceId = take('trace_id')?.trim();
    if (traceId && !/^\w[\w.-]{0,63}$/.test(traceId)) throw invalid('Invalid trace ID');
    query.traceId = traceId;
    const outcome = take('outcome');
    if (['error', 'completed', 'cancelled'].includes(outcome)) query.outcome = outcome;
  }
  if (['events', 'sessions', 'traces'].includes(kind)) {
    const page = parsePositiveInt(take('page'), 1);
    query.page = kind === 'traces' ? Math.min(page, 1_000_000) : page;
    query.pageSize = Math.min(100, parsePositiveInt(take('page_size'), 20));
    query.offset = (query.page - 1) * query.pageSize;
  }
  if (remaining.size) throw invalid('Unsupported or repeated local usage filter.');
  return query;
}

function isTimestamp(value) {
  return Number.isSafeInteger(value) && Number.isFinite(new Date(value).getTime());
}

function todayRange(upstream) {
  const startMs = upstream?.start_ms;
  const endMs = upstream?.end_ms;
  if (!isTimestamp(startMs) || !isTimestamp(endMs) || endMs < startMs || endMs - startMs > DAY_MS) {
    throw new UsageRangeError(502, 'usage_hourly_unavailable', 'Upstream Today usage did not provide a valid day range.');
  }
  return { startMs, endMs };
}

export function prepareUsageRead(endpoint, params, range, { sqliteDbPath }, { openDatabase } = {}) {
  const query = usageQuery(endpoint, params);
  return async (upstreamRange, signal) => {
    const selected = query.kind === 'hourly' ? todayRange(upstreamRange) : range;
    return queryUsage(sqliteDbPath, { ...query, range: selected }, signal, openDatabase);
  };
}

// Keep synchronous dashboard reads off the HTTP thread and limit simultaneous database work.
let usageWorker;
let queryQueue = Promise.resolve();

function createUsageWorker() {
  const worker = new Worker(new URL('./usage-query-worker.mjs', import.meta.url), { execArgv: [] });
  const slot = { worker, pending: null };
  worker.on('message', ({ result, error }) => {
    const { resolve, reject } = slot.pending;
    slot.pending = null;
    worker.unref();
    if (error) reject(new UsageRangeError(error.status, error.type, error.message));
    else resolve(result);
  });
  const stopped = () => {
    if (usageWorker !== slot) return;
    usageWorker = null;
    slot.pending?.reject(new UsageRangeError(503, 'usage_range_unavailable', 'The usage query worker stopped.'));
    slot.pending = null;
  };
  worker.once('error', stopped);
  worker.once('exit', stopped);
  worker.unref();
  return slot;
}

function queryUsage(sqliteDbPath, query, signal, openDatabase) {
  const path = resolveUsageDatabasePath({ sqliteDbPath });
  if (openDatabase) return executeUsageQuery(path, query, openDatabase);
  const task = queryQueue.then(() => {
    signal?.throwIfAborted();
    try {
      const slot = usageWorker ??= createUsageWorker();
      slot.worker.postMessage({ path, query });
      slot.worker.ref();
      slot.pending = Promise.withResolvers();
      return slot.pending.promise;
    } catch {
      throw new UsageRangeError(503, 'usage_range_unavailable', 'Cannot start the usage query.');
    }
  });
  queryQueue = task.then(() => {}, () => {});
  return task;
}
