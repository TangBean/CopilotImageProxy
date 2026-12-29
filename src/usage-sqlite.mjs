import { UsageRangeError } from './usage-response.mjs';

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

async function openUsageDatabase(path, options) {
  const { DatabaseSync } = await import('node:sqlite');
  return new DatabaseSync(path, options);
}

function keyFilter(apiKeyId) {
  if (apiKeyId === undefined) return { where: [], bindings: {} };
  if (apiKeyId === null) return { where: ['api_key_id IS NULL'], bindings: {} };
  return { where: ['api_key_id = :key'], bindings: { ':key': apiKeyId } };
}

// Apply the same filters to aggregates and to all sibling rows of a timed request.
function usageScope(db, columns, { admin, apiKeyId, credential }) {
  const { where, bindings } = keyFilter(apiKeyId);
  if (credential) {
    where.push(`(${providerColumn}) = :provider`, 'upstream_credential = :credential');
    bindings[':provider'] = credential.provider;
    bindings[':credential'] = credential.name;
  }
  const missing = ['safeguard_duration_ms', 'root_session_id', 'api_key_id', 'api_key_name', 'upstream_credential']
    .filter(name => !columns.has(name)).map(name => `, NULL AS ${name}`).join('');
  const filter = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const table = missing || filter ? `(SELECT *${missing} FROM token_usage_events${filter})` : 'token_usage_events';
  return { db, table, bindings, admin };
}

function readSnapshot(db, columns, query) {
  const { kind, range, admin } = query;
  if (kind === 'traces') return getTraces(db, query);

  const scope = usageScope(db, columns, query);
  if (kind === 'hourly') return getUsageHours(scope, range);
  const dataStartMs = db.prepare(`SELECT MIN(created_at_ms) AS start_ms FROM ${scope.table}`).get(scope.bindings).start_ms;
  const result = { period: 'custom', range: rangePayload(range), data_start_ms: dataStartMs };
  if (kind === 'events' || kind === 'sessions') return { ...result, ...getUsagePage(scope, query) };

  result.byModel = getModelSummaries(scope, range);
  result.totals = getTotals(scope, range);
  if (kind === 'daily') {
    result.days = [{
      date: range.date, start_ms: range.startMs, end_ms: range.endMs,
      byModel: result.byModel, totals: result.totals,
    }];
  }
  if (admin) {
    // Keep every credential available in the picker when one is selected.
    const keys = query.credential ? usageScope(db, columns, { admin, apiKeyId: query.apiKeyId }) : scope;
    result.upstreamCredentials = db.prepare(`
      SELECT DISTINCT ${providerColumn} AS provider, upstream_credential AS credential
      FROM ${keys.table} WHERE created_at_ms >= ? AND created_at_ms < ?
        AND TRIM(upstream_credential) <> '' AND (${providerColumn}) IS NOT NULL
      ORDER BY provider, credential
    `).all(keys.bindings, range.startMs, range.endMs);
  }
  return result;
}

export async function executeUsageQuery(path, query, openDatabase = openUsageDatabase) {
  let db;
  try {
    db = await openDatabase(path, { readOnly: true });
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
  return nullableNumberFromRow(row, key) ?? 0;
}

function nullableNumberFromRow(row, key) {
  const value = row?.[key];
  return Number.isFinite(value) ? value : null;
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
    model: stringFromRow(row, 'model') || 'unknown',
  };
}

function stringFromRow(row, key) {
  return nullableStringFromRow(row, key) ?? '';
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
    ...(Object.hasOwn(row, 'upstream_credential') ? { upstream_credential: nullableStringFromRow(row, 'upstream_credential') } : {}),
    user_agent: stringFromRow(row, 'user_agent'),
  };
}

// All response shapes count usage rows and preserve a missing AIU sum as null.
const totalsColumns = `
  COUNT(*) AS request_count,
  COALESCE(SUM(input_tokens), 0) AS input_tokens,
  COALESCE(SUM(output_tokens), 0) AS output_tokens,
  COALESCE(SUM(cache_read_input_tokens), 0) AS cache_read_input_tokens,
  COALESCE(SUM(cache_creation_input_tokens), 0) AS cache_creation_input_tokens,
  SUM(total_nano_aiu) AS total_nano_aiu,
  COALESCE(SUM(total_tokens), 0) AS total_tokens`;

const costColumns = 'cost_currency, SUM(total_cost_nanos) AS total_cost_nanos';
const recordedCost = 'cost_currency IS NOT NULL AND total_cost_nanos IS NOT NULL';

function getTotals({ db, table, bindings }, range) {
  const row = db.prepare(`
    SELECT ${totalsColumns} FROM ${table}
    WHERE created_at_ms >= ? AND created_at_ms < ?
  `).get(bindings, range.startMs, range.endMs);
  const costs = db.prepare(`
    SELECT ${costColumns} FROM ${table}
    WHERE created_at_ms >= ? AND created_at_ms < ? AND ${recordedCost}
    GROUP BY cost_currency ORDER BY cost_currency
  `).all(bindings, range.startMs, range.endMs).map(costFromRow).filter(Boolean);
  return totalsFromRow(row, costs);
}

function groupedCosts({ db, table, bindings }, range, column, ids) {
  const selected = ids ? `AND ${column} IN (${ids.map(() => '?').join(', ')})` : '';
  const rows = db.prepare(`
    SELECT ${column} AS group_id, ${costColumns} FROM ${table}
    WHERE created_at_ms >= ? AND created_at_ms < ? AND ${recordedCost} ${selected}
    GROUP BY ${column}, cost_currency ORDER BY ${column}, cost_currency
  `).all(bindings, range.startMs, range.endMs, ...ids ?? []);
  const costs = new Map();
  for (const row of rows) {
    const cost = costFromRow(row);
    if (!cost) continue;
    if (!costs.has(row.group_id)) costs.set(row.group_id, []);
    costs.get(row.group_id).push(cost);
  }
  return costs;
}

function getSessionSummaries(scope, range, limit, offset) {
  const { db, table, bindings } = scope;
  const rows = db.prepare(`
    SELECT session_id, ${totalsColumns} FROM ${table}
    WHERE created_at_ms >= ? AND created_at_ms < ?
    GROUP BY session_id ORDER BY total_tokens DESC, session_id ASC
    LIMIT ? OFFSET ?
  `).all(bindings, range.startMs, range.endMs, limit, offset);
  const costs = groupedCosts(scope, range, 'session_id', rows.map(row => row.session_id));
  return rows.map(row => ({
    ...totalsFromRow(row, costs.get(row.session_id)), session_id: stringFromRow(row, 'session_id'),
  }));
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
  const { db, table, bindings } = scope;
  const rows = db.prepare(`
    SELECT model, ${totalsColumns} FROM ${table}
    WHERE created_at_ms >= ? AND created_at_ms < ?
    GROUP BY model ORDER BY total_tokens DESC, model ASC
  `).all(bindings, range.startMs, range.endMs);
  const costs = groupedCosts(scope, range, 'model');
  const timings = new Map(getModelTimingRows(scope, range).map(row => [row.model, row]));
  return rows.map(row => modelSummaryFromRow({ ...row, ...timings.get(row.model) }, costs.get(row.model)));
}

function getTraces(db, { range, admin, apiKeyId, traceId, outcome, pageSize, offset }) {
  const { where, bindings } = keyFilter(apiKeyId);
  where.push('created_at_ms >= ?', 'created_at_ms < ?');
  const args = [bindings, range.startMs, range.endMs];
  if (traceId) {
    where.push('trace_id = ?');
    args.push(traceId);
  }
  if (outcome) {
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
  `).all(...args, pageSize, offset);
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

function getEvents({ db, table, bindings, admin }, range, limit, offset) {
  return db.prepare(`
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
  `).all(bindings, range.startMs, range.endMs, limit, offset).map(usageEventFromRow);
}

function getUsagePage(scope, { kind, range, page, pageSize, offset }) {
  const { db, table, bindings } = scope;
  const sessions = kind === 'sessions';
  const total = db.prepare(`
    SELECT ${sessions ? 'COUNT(DISTINCT session_id)' : 'COUNT(*)'} AS total
    FROM ${table} WHERE created_at_ms >= ? AND created_at_ms < ?
  `).get(bindings, range.startMs, range.endMs).total;
  const readPage = sessions ? getSessionSummaries : getEvents;
  const items = offset < total ? readPage(scope, range, pageSize, offset) : [];
  return { items, page, page_size: pageSize, total, total_pages: Math.max(1, Math.ceil(total / pageSize)) };
}
