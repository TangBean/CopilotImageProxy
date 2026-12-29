import { Worker } from 'node:worker_threads';
import { resolveUsageDatabasePath } from './usage-db-path.mjs';

const DAY_MS = 86400000;
const HOUR_MS = 3600000;
const COST_NANOS_PER_UNIT = 1e9;
const providerColumn = "CASE WHEN source = 'copilot' THEN 'github-copilot' ELSE provider_name END";
const generationTime = 'duration_ms - first_token_ms - COALESCE(safeguard_duration_ms, 0)';
const requiredColumns = [
  'id', 'created_at_ms', 'created_at_utc', 'trace_id', 'session_id', 'user_id', 'user_agent',
  'source', 'endpoint', 'provider_name', 'model', 'input_tokens', 'output_tokens',
  'cache_read_input_tokens', 'cache_creation_input_tokens', 'total_tokens', 'total_nano_aiu',
  'cost_currency', 'total_cost_nanos', 'cost_source', 'request_id', 'first_token_ms',
  'duration_ms', 'request_outcome',
];

export class UsageRangeError extends Error {
  constructor(status, type, message) {
    super(message);
    this.name = 'UsageRangeError';
    Object.assign(this, { status, type });
  }
}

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

async function openUsageDatabase(path, options) {
  const { DatabaseSync } = await import('node:sqlite');
  return new DatabaseSync(path, options);
}

function keyFilter(admin, params) {
  const key = params.get('api_key_id');
  if (!admin || key === null) return { where: [], bindings: {} };
  if (key === '__unattributed__') return { where: ['api_key_id IS NULL'], bindings: {} };
  return { where: ['api_key_id = :key'], bindings: { ':key': key } };
}

// Bind the same scope to every aggregate, including sibling rows of a timed request.
function usageScope(db, columns, admin, params, includeCredential = true) {
  const { where, bindings } = keyFilter(admin, params);
  const provider = params.get('upstream_provider');
  const credential = params.get('upstream_credential');
  if (admin && includeCredential && provider && credential && !provider.includes('\0') && !credential.includes('\0')) {
    where.push(`(${providerColumn}) = :provider`, 'upstream_credential = :credential');
    bindings[':provider'] = provider;
    bindings[':credential'] = credential;
  }
  const missing = ['safeguard_duration_ms', 'root_session_id', 'api_key_id', 'api_key_name', 'upstream_credential']
    .filter(name => !columns.has(name)).map(name => `, NULL AS ${name}`).join('');
  const filter = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const table = missing || filter ? `(SELECT *${missing} FROM token_usage_events${filter})` : 'token_usage_events';
  return { db, table, bindings, admin };
}

function readSnapshot(db, columns, query) {
  const { range } = query;
  const admin = query.pathname.startsWith('/admin/');
  const pathname = admin ? query.pathname.slice('/admin'.length) : query.pathname;
  const params = new URLSearchParams(query.params);
  if (pathname === '/token-usage/traces') return getTraces(db, range, params, admin);

  const scope = usageScope(db, columns, admin, params);
  if (pathname === '/token-usage/hourly') return getUsageHours(scope, range);
  const result = getUsageRange(scope, pathname, params, range);
  if (admin && (pathname === '/token-usage' || pathname === '/token-usage/daily')) {
    // The credential picker lists all choices for this key, even while one is selected.
    const keys = usageScope(db, columns, admin, params, false);
    result.upstreamCredentials = db.prepare(`
      SELECT DISTINCT ${providerColumn} AS provider, upstream_credential AS credential
      FROM ${keys.table} WHERE created_at_ms >= ? AND created_at_ms < ?
        AND TRIM(upstream_credential) <> '' AND (${providerColumn}) IS NOT NULL
      ORDER BY provider, credential
    `).all(keys.bindings, range.startMs, range.endMs);
  }
  return result;
}

export async function executeUsageQuery(sqliteDbPath, query, openDatabase = openUsageDatabase) {
  let db;
  try {
    const dbPath = resolveUsageDatabasePath({ sqliteDbPath });
    db = await openDatabase(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 1000');
    db.exec('BEGIN');
    const columns = new Set(db.prepare('PRAGMA table_info(token_usage_events)').all().map((row) => row.name));
    if (requiredColumns.some((column) => !columns.has(column))) {
      throw new UsageRangeError(501, 'usage_range_unavailable',
        'Usage aggregation requires a compatible token_usage_events schema.');
    }
    const result = readSnapshot(db, columns, query);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (error instanceof UsageRangeError) throw error;
    throw new UsageRangeError(501, 'usage_range_unavailable',
      'Cannot read the usage SQLite database. Check sqliteDbPath, database availability and schema.');
  } finally {
    db?.close();
  }
}

export function getUsagePeriod(params) {
  if (params.has('from') || params.has('to')) throw invalid('from and to are not supported. Use period=-Nd or period=-Nday.');
  if (params.getAll('period').length > 1) throw invalid('period must be specified at most once.');
  return params.get('period');
}

export function readUsageRange(pathname, params, range, sqliteDbPath, { signal, openDatabase } = {}) {
  const query = { pathname, params: params.toString(), range };
  return queryUsage(sqliteDbPath, query, signal, openDatabase);
}

function getUsageRange(scope, pathname, params, range) {
  const dataStartMs = scope.db.prepare(`SELECT MIN(created_at_ms) AS start_ms FROM ${scope.table}`).get(scope.bindings).start_ms;
  const base = { period: 'custom', range: rangePayload(range), data_start_ms: dataStartMs };
  if (pathname === '/token-usage/events' || pathname === '/token-usage/sessions') {
    return { ...base, ...getUsagePage(scope, range, params, pathname.endsWith('/sessions')) };
  }
  const result = {
    ...base, byModel: getModelSummaries(scope, range),
    totals: totalsFromRow(getTotalsRow(scope, range), getCostRows(scope, range)),
  };
  if (pathname === '/token-usage/daily') {
    result.days = [{
      date: range.date, start_ms: range.startMs, end_ms: range.endMs,
      byModel: result.byModel, totals: result.totals,
    }];
  }
  return result;
}

function isTimestamp(value) {
  return Number.isSafeInteger(value) && Number.isFinite(new Date(value).getTime());
}

export function createUsageHourlyReader({ sqliteDbPath = null } = {}, { openDatabase } = {}) {
  return async (upstreamRange, signal, adminParams) => {
    const range = { startMs: upstreamRange?.start_ms, endMs: upstreamRange?.end_ms };
    if (!isTimestamp(range.startMs) || !isTimestamp(range.endMs) ||
        range.endMs < range.startMs || range.endMs - range.startMs > DAY_MS) {
      throw new UsageRangeError(502, 'usage_hourly_unavailable', 'Upstream Today usage did not provide a valid day range.');
    }
    const pathname = adminParams ? '/admin/token-usage/hourly' : '/token-usage/hourly';
    return queryUsage(sqliteDbPath, { pathname, range, params: adminParams?.toString() }, signal, openDatabase);
  };
}

function getUsageHours(scope, range) {
  const hours = Array.from({ length: 24 }, (_, index) => ({
    hour: `${String(index).padStart(2, '0')}:00`,
    start_ms: range.startMs + index * HOUR_MS,
    end_ms: range.startMs + (index + 1) * HOUR_MS,
    byModel: [],
  }));
  for (const row of getModelTimingRows(scope, range, true)) {
    hours[row.hour].byModel.push({
      model: stringFromRow(row, 'model') || 'unknown',
      output_tokens_per_second: nullableNumberFromRow(row, 'output_tokens_per_second'),
    });
  }
  const byModel = scope.db.prepare(`
    SELECT model FROM ${scope.table}
    WHERE created_at_ms >= ? AND created_at_ms < ?
    GROUP BY model ORDER BY COALESCE(SUM(total_tokens), 0) DESC, model ASC
  `).all(scope.bindings, range.startMs, range.endMs).map(row => ({ model: stringFromRow(row, 'model') || 'unknown' }));
  return { period: 'today', range: rangePayload(range), hours, byModel };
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
  if (openDatabase) return executeUsageQuery(sqliteDbPath, query, openDatabase);
  const task = queryQueue.then(() => {
    signal?.throwIfAborted();
    try {
      const slot = usageWorker ??= createUsageWorker();
      slot.worker.postMessage({ ...query, path: resolveUsageDatabasePath({ sqliteDbPath }) });
      slot.worker.ref();
      return new Promise((resolve, reject) => { slot.pending = { resolve, reject }; });
    } catch {
      throw new UsageRangeError(503, 'usage_range_unavailable', 'Cannot start the usage query.');
    }
  });
  queryQueue = task.then(() => {}, () => {});
  return task;
}

function rangePayload(range) {
  return {
    end_ms: range.endMs,
    end_utc: new Date(range.endMs).toISOString(),
    start_ms: range.startMs,
    start_utc: new Date(range.startMs).toISOString(),
    display_label: range.displayLabel,
  };
}
function numberFromRow(row, key) {
  const value = row?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}
function nullableNumberFromRow(row, key) {
  const value = row?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
function createCost(currency, totalCostNanos) {
  return {
    amount: totalCostNanos / COST_NANOS_PER_UNIT,
    currency,
    total_cost_nanos: totalCostNanos,
  };
}
function costFromRow(row) {
  const currency = row.cost_currency;
  const totalCostNanos = row.total_cost_nanos;
  if (typeof currency !== 'string' || !currency || typeof totalCostNanos !== 'number' || !Number.isFinite(totalCostNanos)) return null;
  return createCost(currency, totalCostNanos);
}
function eventCostFromRow(row) {
  const cost = costFromRow(row);
  const source = row.cost_source;
  if (!cost || typeof source !== 'string' || !source) return null;
  return { ...cost, source };
}
function totalsFromRow(row, costs = []) {
  return {
    cache_creation_input_tokens: numberFromRow(row, 'cache_creation_input_tokens'),
    cache_read_input_tokens: numberFromRow(row, 'cache_read_input_tokens'),
    costs,
    input_tokens: numberFromRow(row, 'input_tokens'),
    output_tokens: numberFromRow(row, 'output_tokens'),
    request_count: numberFromRow(row, 'request_count'),
    total_nano_aiu: nullableNumberFromRow(row, 'total_nano_aiu'),
    total_tokens: numberFromRow(row, 'total_tokens'),
  };
}
function modelSummaryFromRow(row, costs = []) {
  return {
    ...totalsFromRow(row, costs),
    average_first_token_ms: nullableNumberFromRow(row, 'average_first_token_ms'),
    output_tokens_per_second: nullableNumberFromRow(row, 'output_tokens_per_second'),
    model: typeof row.model === 'string' ? row.model : 'unknown',
  };
}
function stringFromRow(row, key) {
  const value = row[key];
  return typeof value === 'string' ? value : '';
}
function nullableStringFromRow(row, key) {
  const value = row[key];
  return typeof value === 'string' ? value : null;
}
function outputTokensPerSecond(row) {
  const first = nullableNumberFromRow(row, 'first_token_ms');
  const generation = nullableNumberFromRow(row, 'generation_ms');
  const output = numberFromRow(row, 'output_tokens');
  if (row.request_outcome !== 'completed' || row.usage_event_count !== 1 || first === null || first < 0 ||
      generation === null || generation <= 0 || output <= 0) return null;
  const rate = output * 1e3 / generation;
  return Number.isFinite(rate) ? rate : null;
}
function usageEventFromRow(row) {
  return {
    request_id: nullableStringFromRow(row, 'request_id'),
    first_token_ms: nullableNumberFromRow(row, 'first_token_ms'),
    duration_ms: nullableNumberFromRow(row, 'duration_ms'),
    safeguard_duration_ms: nullableNumberFromRow(row, 'safeguard_duration_ms'),
    request_outcome: nullableStringFromRow(row, 'request_outcome'),
    output_tokens_per_second: outputTokensPerSecond(row),
    cache_creation_input_tokens: numberFromRow(row, 'cache_creation_input_tokens'),
    cache_read_input_tokens: numberFromRow(row, 'cache_read_input_tokens'),
    cost: eventCostFromRow(row),
    created_at_ms: numberFromRow(row, 'created_at_ms'),
    created_at_utc: stringFromRow(row, 'created_at_utc'),
    endpoint: stringFromRow(row, 'endpoint'),
    id: numberFromRow(row, 'id'),
    input_tokens: numberFromRow(row, 'input_tokens'),
    model: stringFromRow(row, 'model') || 'unknown',
    output_tokens: numberFromRow(row, 'output_tokens'),
    provider_name: nullableStringFromRow(row, 'provider_name'),
    root_session_id: nullableStringFromRow(row, 'root_session_id'),
    session_id: stringFromRow(row, 'session_id'),
    source: stringFromRow(row, 'source'),
    total_nano_aiu: nullableNumberFromRow(row, 'total_nano_aiu'),
    total_tokens: numberFromRow(row, 'total_tokens'),
    trace_id: stringFromRow(row, 'trace_id'),
    user_id: stringFromRow(row, 'user_id'),
    api_key_id: stringFromRow(row, 'api_key_id') || null,
    api_key_name: stringFromRow(row, 'api_key_name') || null,
    ...(Object.hasOwn(row, 'upstream_credential') ? { upstream_credential: row.upstream_credential } : {}),
    user_agent: stringFromRow(row, 'user_agent'),
  };
}
function getTotalsRow({ db, table, bindings }, range) {
  return db.prepare(`
    SELECT
      COUNT(*) AS request_count,
      COALESCE(SUM(input_tokens), 0) AS input_tokens,
      COALESCE(SUM(output_tokens), 0) AS output_tokens,
      COALESCE(SUM(cache_read_input_tokens), 0) AS cache_read_input_tokens,
      COALESCE(SUM(cache_creation_input_tokens), 0) AS cache_creation_input_tokens,
      SUM(total_nano_aiu) AS total_nano_aiu,
      COALESCE(SUM(total_tokens), 0) AS total_tokens
    FROM ${table}
    WHERE created_at_ms >= ? AND created_at_ms < ?
  `).get(bindings, range.startMs, range.endMs);
}
function getModelRows({ db, table, bindings }, range) {
  return db.prepare(`
    SELECT
      model,
      COUNT(*) AS request_count,
      COALESCE(SUM(input_tokens), 0) AS input_tokens,
      COALESCE(SUM(output_tokens), 0) AS output_tokens,
      COALESCE(SUM(cache_read_input_tokens), 0) AS cache_read_input_tokens,
      COALESCE(SUM(cache_creation_input_tokens), 0) AS cache_creation_input_tokens,
      SUM(total_nano_aiu) AS total_nano_aiu,
      COALESCE(SUM(total_tokens), 0) AS total_tokens
    FROM ${table}
    WHERE created_at_ms >= ? AND created_at_ms < ?
    GROUP BY model
    ORDER BY total_tokens DESC, model ASC
  `).all(bindings, range.startMs, range.endMs);
}
function getCostRows({ db, table, bindings }, range) {
  return db.prepare(`
    SELECT cost_currency, COALESCE(SUM(total_cost_nanos), 0) AS total_cost_nanos
    FROM ${table}
    WHERE created_at_ms >= ? AND created_at_ms < ?
      AND cost_currency IS NOT NULL AND total_cost_nanos IS NOT NULL
    GROUP BY cost_currency
    ORDER BY cost_currency ASC
  `).all(bindings, range.startMs, range.endMs).flatMap((row) => {
    const cost = costFromRow(row);
    return cost ? [cost] : [];
  });
}
function getModelCostMap({ db, table, bindings }, range) {
  const rows = db.prepare(`
    SELECT model, cost_currency, COALESCE(SUM(total_cost_nanos), 0) AS total_cost_nanos
    FROM ${table}
    WHERE created_at_ms >= ? AND created_at_ms < ?
      AND cost_currency IS NOT NULL AND total_cost_nanos IS NOT NULL
    GROUP BY model, cost_currency
    ORDER BY model ASC, cost_currency ASC
  `).all(bindings, range.startMs, range.endMs);
  const costMap = new Map();
  for (const row of rows) {
    const model = stringFromRow(row, 'model') || 'unknown';
    const cost = costFromRow(row);
    if (cost) costMap.set(model, [...costMap.get(model) ?? [], cost]);
  }
  return costMap;
}
function getSessionSummaries({ db, table, bindings }, range, limit, offset) {
  const rows = db.prepare(`
    SELECT
      session_id,
      COUNT(*) AS request_count,
      COALESCE(SUM(input_tokens), 0) AS input_tokens,
      COALESCE(SUM(output_tokens), 0) AS output_tokens,
      COALESCE(SUM(cache_read_input_tokens), 0) AS cache_read_input_tokens,
      COALESCE(SUM(cache_creation_input_tokens), 0) AS cache_creation_input_tokens,
      SUM(total_nano_aiu) AS total_nano_aiu,
      COALESCE(SUM(total_tokens), 0) AS total_tokens
    FROM ${table}
    WHERE created_at_ms >= ? AND created_at_ms < ?
    GROUP BY session_id
    ORDER BY total_tokens DESC, session_id ASC
    LIMIT ? OFFSET ?
  `).all(bindings, range.startMs, range.endMs, limit, offset);
  const sessionIds = rows.map((row) => stringFromRow(row, 'session_id'));
  const costRows = db.prepare(`
    SELECT session_id, cost_currency, COALESCE(SUM(total_cost_nanos), 0) AS total_cost_nanos
    FROM ${table}
    WHERE created_at_ms >= ? AND created_at_ms < ?
      AND session_id IN (${sessionIds.map(() => '?').join(', ')})
      AND cost_currency IS NOT NULL AND total_cost_nanos IS NOT NULL
    GROUP BY session_id, cost_currency
    ORDER BY session_id ASC, cost_currency ASC
  `).all(bindings, range.startMs, range.endMs, ...sessionIds);
  const costMap = new Map();
  for (const row of costRows) {
    const cost = costFromRow(row);
    if (cost) {
      const id = stringFromRow(row, 'session_id');
      costMap.set(id, [...costMap.get(id) ?? [], cost]);
    }
  }
  return rows.map((row) => {
    const session_id = stringFromRow(row, 'session_id');
    return { ...totalsFromRow(row, costMap.get(session_id) ?? []), session_id };
  });
}
function getModelTimingRows({ db, table, bindings }, range, hourly = false) {
  const bucketOrLatency = hourly
    ? `CAST((last_usage_at_ms - :start) / ${HOUR_MS} AS INTEGER) AS hour`
    : 'AVG(first_token_ms) AS average_first_token_ms';
  const grouping = hourly ? 'model, hour' : 'model';
  return db.prepare(`
    WITH selected_requests AS (
      SELECT DISTINCT request_id FROM ${table}
      WHERE created_at_ms >= :start AND created_at_ms < :end AND request_id IS NOT NULL
    ), requests AS (
      SELECT e.request_id, MIN(e.model) AS model,
        MIN(e.created_at_ms) AS first_usage_at_ms,
        MAX(e.created_at_ms) AS last_usage_at_ms,
        SUM(e.output_tokens) AS output_tokens,
        MAX(e.first_token_ms) AS first_token_ms,
        MAX(${generationTime}) AS generation_ms
      FROM selected_requests r JOIN ${table} e USING (request_id)
      GROUP BY e.request_id
      HAVING COUNT(DISTINCT e.model) = 1
        AND COUNT(e.first_token_ms) = COUNT(*)
        AND COUNT(e.duration_ms) = COUNT(*)
        AND COUNT(e.request_outcome) = COUNT(*)
        AND MIN(e.request_outcome) = 'completed'
        AND MAX(e.request_outcome) = 'completed'
        AND MIN(e.first_token_ms) >= 0
        AND MIN(e.duration_ms) >= MAX(e.first_token_ms)
    )
    SELECT model, ${bucketOrLatency},
      1000.0 * SUM(CASE WHEN generation_ms > 0 AND output_tokens > 0 THEN output_tokens END)
        / SUM(CASE WHEN generation_ms > 0 AND output_tokens > 0 THEN generation_ms END)
        AS output_tokens_per_second
    FROM requests
    WHERE first_usage_at_ms >= :start AND last_usage_at_ms < :end
    GROUP BY ${grouping}
    ORDER BY ${grouping}
  `).all({ ...bindings, ':start': range.startMs, ':end': range.endMs });
}
function getModelSummaries(scope, range) {
  const costMap = getModelCostMap(scope, range);
  const timings = new Map(getModelTimingRows(scope, range).map((row) => [stringFromRow(row, 'model'), row]));
  return getModelRows(scope, range).map((row) => {
    const model = stringFromRow(row, 'model') || 'unknown';
    return modelSummaryFromRow({ ...row, ...timings.get(model) }, costMap.get(model) ?? []);
  });
}
function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function getTraces(db, range, params, admin) {
  const page = Math.min(1_000_000, parsePositiveInt(params.get('page'), 1));
  const pageSize = Math.min(100, parsePositiveInt(params.get('page_size'), 20));
  const traceId = params.get('trace_id')?.trim();
  const outcome = params.get('outcome');
  const { where, bindings } = keyFilter(admin, params);
  where.push('created_at_ms >= ?', 'created_at_ms < ?');
  const args = [bindings, range.startMs, range.endMs];
  if (traceId) {
    if (!/^\w[\w.-]{0,63}$/.test(traceId)) throw invalid('Invalid trace ID');
    where.push('trace_id = ?');
    args.push(traceId);
  }
  if (['error', 'completed', 'cancelled'].includes(outcome)) {
    where.push('outcome = ?');
    args.push(outcome);
  }
  const from = `FROM request_traces WHERE ${where.join(' AND ')}`;
  const total = db.prepare(`SELECT COUNT(*) AS total ${from}`).get(...args).total;
  const models = admin ? 'requested_model, actual_model, provider_name' :
    'NULL AS requested_model, NULL AS actual_model, NULL AS provider_name';
  const items = db.prepare(`
    SELECT request_id, trace_id, created_at_ms, ${models}, outcome, status,
      duration_ms, first_token_ms, attempt_count ${from}
    ORDER BY created_at_ms DESC, request_id DESC LIMIT ? OFFSET ?
  `).all(...args, pageSize, (page - 1) * pageSize);
  if (!admin && items.length) {
    const requests = new Map(items.map(item => [item.request_id, item]));
    const usage = db.prepare(`
      SELECT request_id, model FROM token_usage_events
      WHERE request_id IN (${items.map(() => '?').join(', ')})
      GROUP BY request_id, model ORDER BY MIN(id)
    `).all(...requests.keys());
    for (const row of usage) {
      const item = requests.get(row.request_id);
      (item.usage_models ??= []).push(row.model);
    }
  }
  return { items, total };
}

function getUsagePage(scope, range, params, sessions) {
  const { db, table, bindings, admin } = scope;
  const page = parsePositiveInt(params.get('page'), 1);
  const pageSize = Math.min(100, parsePositiveInt(params.get('page_size'), 20));
  const total = db.prepare(`
    SELECT ${sessions ? 'COUNT(DISTINCT session_id)' : 'COUNT(*)'} AS total
    FROM ${table} WHERE created_at_ms >= ? AND created_at_ms < ?
  `).get(bindings, range.startMs, range.endMs).total;
  const offset = (page - 1) * pageSize;
  let items = [];
  if (offset < total) {
    items = sessions ? getSessionSummaries(scope, range, pageSize, offset) : db.prepare(`
      SELECT id, created_at_ms, created_at_utc, trace_id, session_id, source,
        ${admin ? 'user_id, upstream_credential' : "CASE WHEN source = 'copilot' THEN 'GitHub' ELSE user_id END AS user_id"},
        root_session_id, api_key_id, api_key_name,
        endpoint, provider_name, model, input_tokens, output_tokens,
        cache_read_input_tokens, cache_creation_input_tokens, total_nano_aiu, total_tokens,
        cost_currency, total_cost_nanos, cost_source, request_id, first_token_ms,
        duration_ms, safeguard_duration_ms, ${generationTime} AS generation_ms, request_outcome, user_agent,
        (SELECT COUNT(*) FROM ${table} sibling
          WHERE sibling.request_id = event.request_id) AS usage_event_count
      FROM ${table} event
      WHERE created_at_ms >= ? AND created_at_ms < ?
      ORDER BY created_at_ms DESC, id DESC
      LIMIT ? OFFSET ?
    `).all(bindings, range.startMs, range.endMs, pageSize, offset).map(usageEventFromRow);
  }
  return { items, page, page_size: pageSize, total, total_pages: Math.max(1, Math.ceil(total / pageSize)) };
}
