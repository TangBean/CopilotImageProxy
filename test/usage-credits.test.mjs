import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createProxyServer } from '../src/server.mjs';
import { createUsageDb } from './helpers/usage-db.mjs';
import {
  creditDatabasePath, creditRange, creditSnapshot, dailyCredits, executeCreditQuery,
} from '../src/usage-credits.mjs';

const minute = 60_000;
const day = 24 * 60 * minute;
const start = Date.parse('2026-12-14T16:00:00Z');
const range = creditRange('-1d', '+08:00', start + day);
const resetDate = '2027-01-01T00:00:00Z';
const sample = (minutes, used) => ({ at: start + minutes * minute, used, reset: Date.parse(resetDate) });
const usage = (id, credits) => ({
  id, login: 'user' + id, token_based_billing: true, quota_reset_date_utc: resetDate,
  quota_snapshots: { premium_interactions: { credits_used: credits, entitlement: 1000, remaining: 1 } },
});

test('uses the reported counter including zero and rejects expired, request-based or unidentified accounts', () => {
  assert.equal(creditSnapshot(usage(123, 0), start).used, 0);
  assert.equal(creditSnapshot(usage(123, 4.75), start).used, 4.75);
  for (const invalid of [
    usage(null, 2), usage(1, null), usage(1, -1), usage(1, '4'), usage(1, Infinity),
    { ...usage(1, 5), token_based_billing: false }, { ...usage(1, 4), quota_reset_date_utc: '2026-01-01' },
  ]) assert.throws(() => creditSnapshot(invalid, start), { type: 'usage_credits_unavailable' });
});

test('a first sample is a baseline, then unchanged readings give zero, and partial days retain measured hours', () => {
  assert.deepEqual(dailyCredits([], range), []);
  const first = sample(670, 98765);
  assert.deepEqual(dailyCredits([first], range), [
    { date: '2026-12-15', credits: null, from: '11:10', to: '11:10', partial: true,
      start_ms: first.at + 1, end_ms: first.at + 1 },
  ]);
  assert.equal(dailyCredits([first, sample(680, first.used)], range)[0].credits, 0);
  assert.deepEqual(dailyCredits([sample(-720, 1), first, sample(740, 98768.5)], range), [
    { date: '2026-12-15', credits: 3.5, from: '11:10', to: '12:20', partial: true,
      start_ms: first.at + 1, end_ms: sample(740).at + 1 },
  ]);
});

test('a near-midnight closing sample carries into the next day exactly once across native and fixed-offset dates', () => {
  const readings = [sample(-4, 70), sample(2, 73), sample(1436, 85), sample(1440, 87)];
  assert.deepEqual(dailyCredits(readings, range), [
    { date: '2026-12-15', credits: 15, from: '00:00', to: '23:56', partial: false,
      start_ms: sample(-4).at + 1, end_ms: sample(1436).at + 1 },
  ]);
  const midnight = new Date(2026, 11, 15).getTime();
  const native = readings.map(row => ({ ...row, at: row.at - start + midnight }));
  const result = dailyCredits(native, creditRange('last_7_days', 'Z', midnight + day + minute));
  assert.deepEqual(result.map(row => [row.date, row.credits]), [
    ['2026-12-14', null], ['2026-12-15', 15], ['2026-12-16', 2],
  ]);
  assert.equal(creditRange('this_week', 'Z', midnight).startMs, new Date(2026, 11, 14).getTime());
  assert.equal(creditRange('this_month', 'Z', midnight).startMs, new Date(2026, 11, 1).getTime());
  assert.equal(creditRange('today', 'Z', midnight + minute).startMs, midnight);
});

test('UTC cycle reset inside a local day adds the new cycle only, counter regressions stay unknown', () => {
  const reset = Date.parse(resetDate);
  const localDay = creditRange('-1d', '+08:00', reset + day);
  const next = Date.parse('2027-02-01T00:00:00Z');
  const rows = [
    { at: reset - 482 * minute, used: 990, reset },
    { at: reset - minute, used: 1000, reset },
    { at: reset + minute, used: 3, reset: next },
    { at: reset + 955 * minute, used: 7, reset: next },
  ];
  assert.equal(dailyCredits(rows, localDay)[0].credits, 17);
  const [corrected] = dailyCredits([sample(4, 400), sample(20, 350), sample(30, 450)], range);
  assert.equal(corrected.credits, null);
  assert.equal(corrected.discontinuity, true);
});

test('out-of-order snapshots use GitHub timestamps and USD excludes the unobserved interval before reset', async t => {
  const reset = Date.parse(resetDate);
  const localDay = creditRange('-1d', '+08:00', reset + day);
  const { path, insert } = await createUsageDb(t);
  const creditDbPath = path + '.credits';
  const charge = (at, nanos) => insert({ created_at_ms: at, user_id: 'user7', source: 'copilot',
    total_cost_nanos: nanos, cost_currency: 'USD' });
  charge(localDay.startMs - minute, 10e7);
  charge(reset - 2 * minute, 2e7);
  charge(reset - 1, 500e7);
  charge(reset, 4e7);
  const read = async (at, value) => {
    const raw = usage(7, value);
    if (at >= reset) raw.quota_reset_date_utc = '2027-02-01T00:00:00Z';
    raw.quota_snapshots.premium_interactions.timestamp_utc = new Date(at).toISOString();
    const sample = creditSnapshot(raw, reset + day);
    return executeCreditQuery(creditDbPath, { sample, range: localDay, login: raw.login, usageDbPath: path });
  };
  await read(localDay.startMs - minute, 990);
  await read(reset + minute, 4);
  const { days: [result] } = await read(reset - minute, 992);
  assert.equal(result.credits, 6);
  assert.equal(result.cost_nanos, 6e7);
  assert.deepEqual(result.reset_gap, { start_ms: reset - minute + 1, end_ms: reset });
  charge(reset + 1, null);
  const repeated = await read(reset + minute, 4);
  assert.equal(repeated.days[0].credits, 6);
  assert.equal(repeated.days[0].cost_nanos, null);
  const midnight = creditRange('-1d', 'Z', reset + day);
  const afterReset = dailyCredits([
    { at: reset - minute, used: 992, reset },
    { at: reset + minute, used: 4, reset: Date.parse('2027-02-01T00:00:00Z') },
  ], midnight)[0];
  assert.equal(afterReset.start_ms, reset);
  assert.equal(afterReset.credits, 4);
});

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

test('credit history persists by account, uses the selected credentials and fails closed for isolated keys', async t => {
  const root = await mkdtemp(join(tmpdir(), 'copilot-credit-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const creditDbPath = creditDatabasePath(root);
  const yesterday = creditRange('-1day', '+08:00');
  const boundary = yesterday.startMs + 60 * minute;
  const end = boundary + 30 * minute;
  const cost = (at, user, usd, extra = {}) => ({
    created_at_ms: at, user_id: user, source: 'copilot', cost_currency: 'USD',
    total_cost_nanos: usd * 1e9, ...extra,
  });
  const { path: sqliteDbPath } = await createUsageDb(t, [
    cost(boundary, 'User1', 99), cost(boundary, 'User2', 88),
    cost(boundary + 1, 'User1', 0.10), cost(end, 'User1', 0.03, { request_outcome: 'cancelled' }),
    cost(end + 1, 'User1', 45), cost(end, 'User2', 0.5),
    cost(end, 'User1', 1000, { source: 'provider' }), cost(end, 'User1', 500, { cost_currency: 'CNY' }),
  ]);
  const reset = new Date(Date.now() + 3 * day).toISOString();
  const data = (id, value) => ({ ...usage(id, value), quota_reset_date_utc: reset });
  for (const [id, value, minutes] of [[1, 100, 60], [1, 109, 90], [2, 500, 60], [2, 550, 90]]) {
    const snapshot = creditSnapshot(data(id, value), yesterday.startMs + minutes * minute);
    await executeCreditQuery(creditDbPath, { sample: snapshot });
  }
  const requests = [];
  const upstream = await listen(t, http.createServer((req, res) => {
    const key = req.headers['x-api-key'];
    requests.push([req.url, key]);
    res.writeHead(key === 'denied' ? 401 : 200, {
      'content-type': 'application/json', 'x-api-key-usage-isolated': String(key === 'isolated'),
    });
    res.end(JSON.stringify(key === 'denied' ? {} : data(key === 'first' ? 1 : 2, 999)));
  }));
  const proxy = await listen(t, createProxyServer({ config: { upstream: upstream + '/base', sqliteDbPath }, creditDbPath }));
  const url = proxy + '/token-usage/credits?period=-1d';
  for (const [key, expected, costNanos, cancelledNanos] of [['first', 9, 13e7, 3e7], ['second', 50, 5e8, 0]]) {
    const response = await fetch(url, { headers: { 'x-api-key': key, origin: 'http://localhost:43000' } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('access-control-allow-origin'), 'http://localhost:43000');
    assert.deepEqual(await response.json(), {
      days: [{ date: yesterday.date, credits: expected, from: '01:00', to: '01:30', partial: true,
        start_ms: boundary + 1, end_ms: end + 1, cost_nanos: costNanos, cancelled_nanos: cancelledNanos }],
    });
    assert.deepEqual(requests.at(-1), ['/base/usage', key]);
  }
  for (const [key, status] of [['isolated', 403], ['denied', 401]]) {
    const response = await fetch(url, { headers: { 'x-api-key': key } });
    assert.equal(response.status, status);
    assert.doesNotMatch(await response.text(), /credits_used|"days"/);
  }
  assert.equal((await fetch(url, { method: 'OPTIONS' })).status, 204);
  assert.equal((await fetch(url, { method: 'POST' })).status, 405);
  assert.equal((await fetch(url + '&period=today')).status, 400);
  assert.equal((await fetch(proxy + '/token-usage/credits?period=bad')).status, 400);
  assert.equal(requests.length, 4);
});
