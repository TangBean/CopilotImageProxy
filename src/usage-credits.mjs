import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveUsageDatabasePath } from './usage-db-path.mjs';
import { queryUsage, resolveRelativeDayRange, UsageRangeError } from './usage-range.mjs';

const interval = 5 * 60_000;
const boundaryTolerance = 2 * interval;

export function creditDatabasePath(root = fileURLToPath(new URL('../', import.meta.url))) {
  return join(root, '.run', 'copilot-credits.sqlite');
}

function unavailable(message) {
  return new UsageRangeError(502, 'usage_credits_unavailable', message);
}

export function creditSnapshot(usage, receivedAt = Date.now()) {
  const quota = usage?.quota_snapshots?.premium_interactions;
  const used = quota?.credits_used;
  const timestamp = Date.parse(quota?.timestamp_utc);
  const at = Number.isFinite(timestamp) && timestamp <= receivedAt + boundaryTolerance ? timestamp : receivedAt;
  const reset = Date.parse(usage?.quota_reset_date_utc ?? usage?.quota_reset_date);
  const id = usage?.id;
  const validId = Number.isSafeInteger(id) ? id > 0 : typeof id === 'string' && /^[1-9]\d*$/.test(id);
  if ((quota?.token_based_billing ?? usage?.token_based_billing) !== true ||
      !validId || !Number.isFinite(used) || used < 0 || !Number.isFinite(reset) || reset <= at) {
    throw unavailable('GitHub did not return an account credit counter for this billing cycle.');
  }
  const account = createHash('sha256').update('github-id:' + id).digest('hex');
  return { account, at, used, reset };
}

export function creditRange(period, timezone, now = Date.now()) {
  const relative = resolveRelativeDayRange(period, timezone, () => now);
  if (relative) return relative;
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  switch (period) {
    case 'today': break;
    case 'this_week': start.setDate(start.getDate() - (start.getDay() + 6) % 7); break;
    case 'this_month': start.setDate(1); break;
    case 'last_7_days': start.setDate(start.getDate() - 6); break;
    case 'last_30_days': start.setDate(start.getDate() - 29); break;
    case 'lifetime': start.setTime(0); break;
    default: throw new UsageRangeError(400, 'invalid_request_error', 'Unsupported daily credit period.');
  }
  return { startMs: start.getTime(), endMs: now + 1 };
}

function calendarDay(at, range) {
  if (range.date) return range;
  const start = new Date(at);
  start.setHours(0, 0, 0, 0);
  const date = [start.getFullYear(), String(start.getMonth() + 1).padStart(2, '0'),
    String(start.getDate()).padStart(2, '0')].join('-');
  const startMs = start.getTime();
  start.setDate(start.getDate() + 1);
  return { date, startMs, endMs: start.getTime() };
}

function sampleTime(at, day, range) {
  return range.date ? new Date(at - day.startMs).toISOString().slice(11, 16)
    : new Date(at).toTimeString().slice(0, 5);
}

export function dailyCredits(samples, range) {
  const days = [];
  let previous, day, row;
  function finishDay() {
    if (!row) return;
    row.to = sampleTime(previous.at, day, range);
    row.end_ms = previous.at + 1;
    row.partial ||= Math.min(day.endMs, range.endMs) - previous.at > boundaryTolerance;
    days.push(row);
  }
  for (const sample of samples) {
    if (sample.at >= range.endMs) break;
    if (sample.at < range.startMs) {
      previous = sample;
      continue;
    }
    if (!day || sample.at >= day.endMs) {
      finishDay();
      day = calendarDay(sample.at, range);
      // A distant reading before midnight cannot assign overnight usage to either day.
      if (previous && day.startMs - previous.at > boundaryTolerance) previous = null;
      // Counter readings include charges through the instant of observation.
      const from = previous?.at ?? sample.at;
      row = { date: day.date, credits: null, start_ms: from + 1,
        from: sampleTime(Math.max(day.startMs, from), day, range), partial: from > day.startMs };
    }
    if (previous && !row.discontinuity) {
      if (previous.reset <= sample.at && previous.reset !== sample.reset) {
        // The previous cycle's charges between the last reading and reset are unknowable.
        if (previous.reset <= day.startMs) {
          row.start_ms = previous.reset;
        } else if (previous.at + 1 < previous.reset) {
          row.reset_gap = { start_ms: previous.at + 1, end_ms: previous.reset };
          row.partial = true;
        }
        row.credits = (row.credits ?? 0) + sample.used;
      } else if (previous.reset !== sample.reset || sample.used < previous.used) {
        row.discontinuity = true;
        row.credits = null;
      } else {
        row.credits = (row.credits ?? 0) + (sample.used - previous.used);
      }
    }
    previous = sample;
  }
  finishDay();
  return days;
}

function matchCopilotCosts(DatabaseSync, usageDbPath, login, days, range) {
  if (!login) return { days, cost_error: 'Account identity unavailable.' };
  let db;
  try {
    db = new DatabaseSync(usageDbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 1000; BEGIN');
    // Without the selectivity hint, SQLite scans the source index for every day.
    const account = "likely(source = 'copilot') AND user_id = ? COLLATE NOCASE";
    const first = db.prepare(`SELECT MIN(created_at_ms) AS at FROM token_usage_events WHERE ${account}`).get(login).at;
    if (first === null) return { days, cost_error: 'No local Copilot requests for this account.' };
    const costs = db.prepare(`SELECT COUNT(*) AS requests,
      COUNT(CASE WHEN cost_currency = 'USD' THEN total_cost_nanos END) AS priced,
      SUM(total_cost_nanos) AS nanos,
      SUM(CASE WHEN request_outcome = 'cancelled' THEN total_cost_nanos ELSE 0 END) AS cancelled
      FROM token_usage_events WHERE ${account} AND created_at_ms >= ? AND created_at_ms < ?
      AND (created_at_ms < ? OR created_at_ms >= ?)
      AND (cost_currency = 'USD' OR cost_currency IS NULL)`);
    const measured = new Map(days.map(row => [row.date, row]));
    const result = [];
    let cursor = Math.max(range.startMs, Math.min(first, days[0]?.start_ms ?? first));
    while (cursor < range.endMs) {
      const day = calendarDay(cursor, range);
      const row = measured.get(day.date) ?? { date: day.date, credits: null };
      const matched = row.credits !== null;
      const start = matched ? row.start_ms : day.startMs;
      const end = matched ? row.end_ms : Math.min(day.endMs, range.endMs);
      const gap = matched ? row.reset_gap : null;
      const cost = costs.get(login, start, end, gap?.start_ms ?? 0, gap?.end_ms ?? 0);
      const complete = cost.priced === cost.requests && (!matched || start >= first);
      result.push({ ...row, cost_nanos: complete ? cost.nanos : null,
        cancelled_nanos: complete ? cost.cancelled : null });
      cursor = day.endMs;
    }
    return { days: result };
  } catch {
    return { days, cost_error: 'Cannot read local Copilot costs for this account.' };
  } finally {
    db?.close();
  }
}

// Only this sidecar is writable. The upstream token usage database stays read-only.
export async function executeCreditQuery(path, { sample, range, login, usageDbPath }) {
  const { DatabaseSync } = await import('node:sqlite');
  let db;
  try {
    mkdirSync(dirname(path), { recursive: true });
    db = new DatabaseSync(path);
    db.exec(`PRAGMA busy_timeout = 1000;
      CREATE TABLE IF NOT EXISTS credit_samples (
        account TEXT NOT NULL, at INTEGER NOT NULL, used REAL NOT NULL, reset INTEGER NOT NULL,
        PRIMARY KEY (account, at)
      ) WITHOUT ROWID`);
    db.prepare('INSERT OR IGNORE INTO credit_samples (account, at, used, reset) VALUES (?, ?, ?, ?)')
      .run(sample.account, sample.at, sample.used, sample.reset);
    if (!range) return;
    const samples = db.prepare(`SELECT at, used, reset FROM credit_samples
      WHERE account = ? AND at >= ? AND at < ? ORDER BY at`)
      .iterate(sample.account, range.startMs - boundaryTolerance, range.endMs);
    return matchCopilotCosts(DatabaseSync, usageDbPath, login, dailyCredits(samples, range), range);
  } catch {
    throw unavailable('Cannot update the local GitHub credit history.');
  } finally {
    db?.close();
  }
}

export function recordCredits(usage, range, signal, { creditDbPath = creditDatabasePath(), sqliteDbPath }) {
  const sample = creditSnapshot(usage);
  const query = { pathname: '/token-usage/credits', sample };
  if (range) {
    query.range = range.date ? range : { ...range, endMs: Math.max(range.endMs, sample.at + 1) };
    query.login = typeof usage.login === 'string' ? usage.login.trim() : '';
    query.usageDbPath = resolveUsageDatabasePath({ sqliteDbPath });
  }
  return queryUsage(creditDbPath, query, signal);
}

export function startCreditSampling(upstream, signal, log, path) {
  let timer;
  const poll = async () => {
    try {
      const response = await fetch(upstream + '/usage', {
        redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      });
      if (!response.ok || response.headers.get('x-api-key-usage-isolated') === 'true') {
        await response.body?.cancel();
        return;
      }
      await recordCredits(await response.json(), null, signal, { creditDbPath: path });
    } catch {
      if (!signal.aborted) log({ event: 'credit_sample_unavailable', level: 'debug' });
    } finally {
      if (!signal.aborted) timer = setTimeout(poll, interval).unref();
    }
  };
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  void poll();
}
