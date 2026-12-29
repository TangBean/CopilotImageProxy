import assert from 'node:assert/strict';
import test from 'node:test';
import { Window } from 'happy-dom';
import { installUsageViewer } from '../src/usage-viewer-client.mjs';
import { dashboard, daily, nativeReply } from './helpers/console.mjs';
import { find, hourlySummary, marked } from './helpers/usage-trends.mjs';

const points = (view, chart) => marked(view.document, chart + '-day');
const values = (view, chart) => find(view.document, chart + '-values').textContent;
const rows = ['/token-usage/events', '/token-usage/sessions'];
const local = ['/token-usage/hourly', '/__session-titles'];

for (const split of [true, false]) {
  test(`${split ? 'separate summary and daily' : 'combined daily summary'} responses work without any Console JS bindings`, async t => {
    const view = await dashboard(t, { query: '?period=week', split });
    const { document } = view;
    assert.equal(view.period.value, 'last_7_days');
    assert.deepEqual(view.paths, [...(split ? ['/token-usage'] : []), '/token-usage/daily', ...rows, '/__session-titles']);
    assert.equal(points(view, 'output-speed').length, daily.days.length);
    assert.equal(points(view, 'cost').length, daily.days.length);
    const host = document.querySelector('[data-cip-trends]');
    assert.equal(host.previousElementSibling.id, 'native-trend');
    assert.equal(host.nextElementSibling.id, 'token-usage-breakdown');
    assert.deepEqual(view.cells, ['Local <test> title', 'Local <test> title']);
    assert.equal(document.querySelector('test'), null);
    await view.change('today');
    assert.equal(points(view, 'output-speed').length, 24);
    assert.equal(marked(document, 'cost-panel').length, 0);
    assert.equal(view.paths.filter(path => path.endsWith('hourly')).length, 1);
  });
}

test('relative aliases survive both pagers, trace lists, refresh and period changes', async t => {
  const view = await dashboard(t, { query: '?period=-34+D' });
  assert.equal(view.period.value, '-34day');
  assert.equal(view.window.location.search, '?period=-34day');
  assert.equal(view.period.lastElementChild.textContent, '2026-11-01 (-34 Day)');
  assert.equal(points(view, 'output-speed').length, 1);
  assert.equal(points(view, 'cost').length, 1);
  assert.deepEqual(view.paths, ['/token-usage/daily', ...rows, '/__session-titles']);
  for (const name of ['/events', '/sessions', '/traces']) await view.send(name, { page: 2 });
  const cells = view.document.querySelectorAll('td[title]');
  for (const cell of cells) {
    cell.title = 'thread-2';
    cell.textContent = 'thread-2';
  }
  await view.settle();
  assert.deepEqual(view.cells, ['Next thread', 'Next thread']);
  assert.equal(view.paths.filter(path => path.endsWith('titles')).length, 1);
  await view.refresh();
  for (const { url } of view.calls.filter(({ url }) => url.pathname.startsWith('/token-usage'))) {
    assert.equal(url.searchParams.get('period'), '-34day');
  }
  await view.change('today');
  assert.equal(view.window.location.search, '?period=today');
  assert.equal(points(view, 'output-speed').length, 24);
  await view.change('-34day');
  assert.equal(points(view, 'cost').length, 1);
  assert.equal(view.window.location.search, '?period=-34day');
});

test('the native trend and both extension charts keep independent selections when refreshed', async t => {
  const view = await dashboard(t, { query: '?period=week' });
  const { document } = view;
  const count = view.calls.length;
  document.querySelector('#native-trend button').click();
  find(document, 'output-speed-metric', 'model-alpha').click();
  points(view, 'output-speed')[0].dispatchEvent(new view.window.Event('click'));
  find(document, 'cost-total').click();
  points(view, 'cost')[1].dispatchEvent(new view.window.Event('focus'));
  assert.equal(view.calls.length, count);
  await view.refresh();
  assert.match(values(view, 'output-speed'), /^11\/01model-alpha:/);
  assert.match(values(view, 'cost'), /^11\/02Total:/);
  assert.equal(find(document, 'cost-total').getAttribute('aria-pressed'), 'true');
  assert.equal(find(document, 'output-speed-metric', 'model-alpha').getAttribute('aria-pressed'), 'true');
  assert.equal(view.calls.length, count * 2);
  document.documentElement.lang = 'zh';
  await view.settle();
  assert.equal(document.getElementById('output-speed-title').textContent, '输出速度 (tokens/s)');
  assert.match(values(view, 'cost'), /^11\/02总计:/);
});

test('only same-origin usage GETs participate and the original response remains readable', async t => {
  const view = await dashboard(t, { query: '?period=-2d&endpoint=https://elsewhere.invalid' });
  const count = view.calls.length;
  for (const input of [
    '/token-usage/traces/record?period=today', '/v1/token-usage?period=today',
    'https://elsewhere.invalid/token-usage?period=today', '/admin/token-usage?period=today', '/console/assets/new.js',
  ]) {
    const response = await view.window.fetch(input);
    await response.json();
    assert.equal(view.calls.at(-1).url.href, new URL(input, view.window.location.href).href);
  }
  await view.window.fetch('/token-usage?period=today', { method: 'POST' });
  assert.equal(view.calls.at(-1).url.search, '?period=today');
  await view.settle();
  assert.equal(view.calls.length, count + 6);
  const own = await view.send('/daily');
  const data = await own.json();
  assert.equal(data.period, 'custom');
  assert.equal(data.days.length, 1);
});

test('without a known picker, native Today requests stay native and repeated fetches remain fresh', async t => {
  const view = await dashboard(t, { html: '<main>Other layout</main>', query: '?period=-3d' });
  await view.refresh();
  await view.refresh();
  assert.deepEqual(view.paths, ['/token-usage', ...rows, '/token-usage', ...rows]);
  assert.ok(view.calls.every(call => call.url.searchParams.get('period') === 'today'));
  assert.equal(view.document.body.textContent, 'Other layout');
});

test('late module startup restores the requested day after the native URL has already changed', async t => {
  const window = new Window({ url: 'http://localhost:4142/console/usage?period=today' });
  t.after(() => window.close());
  const { document } = window;
  document.body.innerHTML = '<main><select><option value="today">Today</option><option value="this_week">Week</option></select>' +
    '<section id="token-usage-breakdown"></section></main>';
  const calls = [];
  window.fetch = async input => {
    const url = new URL(input, window.location.href);
    calls.push(url.searchParams.get('period'));
    return Response.json(nativeReply(url));
  };
  document.querySelector('select').addEventListener('change', () => {
    void window.fetch('/token-usage/daily?period=today');
  });
  await installUsageViewer(window, '-1day');
  await window.happyDOM.waitUntilComplete();
  assert.equal(window.location.search, '?period=-1day');
  assert.deepEqual(calls, ['-1day']);
  assert.equal(marked(document, 'cost-day').length, 1);
});

test('the title reader only replaces session cells, even when an ID matches the model or trace', async t => {
  const view = await dashboard(t, { query: '?period=week' });
  const table = view.document.createElement('table');
  table.innerHTML = '<thead><tr><th>Model</th><th>Session</th><th>Trace</th></tr></thead>' +
    '<tbody><tr><td class="font-mono" title="thread-1">thread-1</td>' +
    '<td title="thread-1">thread-1</td><td title="thread-1"><button>thread-1</button></td></tr></tbody>';
  view.document.querySelector('main').append(table);
  await view.settle();
  assert.deepEqual([...table.querySelectorAll('td')].map(node => node.textContent), ['thread-1', 'Local <test> title', 'thread-1']);
  assert.ok(table.querySelector('button'));
});

test('local requests use only the same-origin scope and active credential', async t => {
  for (const headers of [{ 'x-api-key': 'fixture' }, { authorization: 'Bearer fixture' }]) {
    const view = await dashboard(t, { headers });
    assert.deepEqual(view.paths, ['/token-usage', ...rows, ...local]);
    for (const call of view.calls.slice(-2)) {
      assert.equal(call.url.origin, 'http://localhost:4142');
      assert.deepEqual(Object.fromEntries(call.headers), headers);
      assert.equal(call.init.mode, 'same-origin');
      assert.equal(call.init.redirect, 'error');
      assert.equal(call.init.cache, 'no-store');
    }
  }
});

test('titles and hours settle independently of native tables, and missing titles recover on refresh', async t => {
  const hours = Promise.withResolvers();
  let fail = true;
  const view = await dashboard(t, { respond(url) {
    if (url.pathname.endsWith('hourly')) return hours.promise;
    if (fail && url.pathname.endsWith('titles')) return new Response(null, { status: 503 });
  } });
  assert.equal(points(view, 'output-speed').length, 0);
  assert.deepEqual(view.cells, ['thread-1', 'thread-1']);
  hours.resolve(hourlySummary({ 5: { alpha: 8 } }));
  await view.settle();
  assert.equal(points(view, 'output-speed').length, 24);
  fail = false;
  await view.refresh();
  assert.deepEqual(view.cells, ['Local <test> title', 'Local <test> title']);
});

test('a slow sessions page does not block hours or titles for the events already shown', async t => {
  const sessions = Promise.withResolvers();
  const view = await dashboard(t, { respond(url) {
    if (url.pathname.endsWith('/sessions')) return sessions.promise;
  } });
  assert.equal(points(view, 'output-speed').length, 24);
  assert.equal(view.cells[0], 'Local <test> title');
  sessions.resolve({ period: 'today', items: [{ session_id: 'thread-2' }] });
  await view.settle();
  assert.deepEqual(view.paths, ['/token-usage', ...rows, ...local]);
});

test('a local isolation response cancels its sibling and prevents stale data from repainting', async t => {
  for (const blocked of local) {
    const delayed = Promise.withResolvers();
    const view = await dashboard(t, { respond(url) {
      if (url.pathname === blocked) {
        return new Response(null, { status: 403, headers: { 'x-api-key-usage-isolated': 'true' } });
      }
      if (local.includes(url.pathname)) return delayed.promise;
    } });
    assert.ok(view.calls.find(call => call.url.pathname === blocked).init.signal.aborted);
    delayed.resolve(blocked.endsWith('titles') ? hourlySummary({ 1: { stale: 88 } }) : { 'thread-1': 'stale' });
    await view.settle();
    assert.equal(view.cells[0], 'thread-1');
    assert.equal(points(view, 'output-speed').length, 0);
    assert.match(find(view.document, 'output-speed-panel').textContent, /isolated/);
  }
});

test('returning to an already populated usage panel reloads after releasing the previous view', async t => {
  for (const admin of [false, true]) {
    let title = 'before';
    const view = await dashboard(t, { admin, respond(url) {
      if (url.pathname.endsWith('/__session-titles')) return { 'thread-1': title };
    } });
    const main = view.document.querySelector('main');
    assert.equal(view.cells[0], 'before');
    main.remove();
    await view.settle();
    assert.ok(view.calls.slice(-2).every(call => call.init.signal.aborted));
    assert.equal(main.querySelector('td[title]').textContent, 'thread-1');
    assert.equal(points(view, 'output-speed').length, 0);
    const count = view.calls.length;
    title = 'after';
    view.document.body.append(main);
    await view.settle();
    assert.equal(view.calls.length, count * 2);
    assert.equal(points(view, 'output-speed').length, 24);
    assert.equal(view.cells[0], 'after');
  }
});

test('late summary fallbacks from old periods or key filters cannot replace the current daily view', async t => {
  const view = await dashboard(t, { admin: true, query: '?period=last_30_days' });
  await view.refresh({ api_key_id: 'active' });
  const chart = find(view.document, 'output-speed-chart');
  assert.ok(chart);
  for (const extra of [
    { period: 'last_7_days' }, { api_key_id: 'old' }, { upstream_provider: 'other', upstream_credential: 'old' },
  ]) {
    const response = await view.send('', extra);
    assert.equal(response.status, 200);
    await view.settle();
    assert.equal(find(view.document, 'output-speed-chart'), chart);
    assert.equal(points(view, 'cost').length, daily.days.length);
    assert.equal(view.cells[0], 'Local <test> title');
  }
});

test('a failed relative day normalized to a lone Today summary cannot replace the next view', async t => {
  for (const period of ['today', 'last_7_days']) {
    const delayed = Promise.withResolvers();
    const view = await dashboard(t, { admin: true, query: '?period=-1d', respond(url) {
      if (url.searchParams.get('api_key_id') !== 'old') return;
      if (url.pathname.endsWith('/daily')) return delayed.promise;
      if (url.pathname.endsWith('/hourly')) return hourlySummary({ 9: { stale: 999 } });
    } });
    const fallback = view.send('/daily', { api_key_id: 'old' }).then(response => {
      assert.equal(response.status, 501);
      return view.send('', { period: 'today', api_key_id: 'old' });
    });
    await view.change(period);
    await view.refresh({ api_key_id: 'active' });
    const chart = find(view.document, 'output-speed-chart');
    assert.ok(chart);
    const count = view.calls.length;
    delayed.resolve(new Response(null, { status: 501 }));
    assert.equal((await fallback).status, 200);
    await view.settle();
    assert.equal(view.calls.length, count + 1);
    assert.equal(find(view.document, 'output-speed-chart'), chart);
    assert.equal(view.cells[0], 'Local <test> title');
  }
});

test('late hourly results cannot overwrite a new refresh, period or credential', async t => {
  const older = Promise.withResolvers();
  const later = Promise.withResolvers();
  const queue = [older.promise, hourlySummary({ 11: { alpha: 45 } }), later.promise];
  const view = await dashboard(t, { respond(url) {
    if (url.pathname.endsWith('/hourly')) return queue.shift();
  } });
  await view.refresh();
  older.resolve(hourlySummary({ 9: { old: 999 } }));
  await view.settle();
  assert.match(values(view, 'output-speed'), /11:00alpha: 45/);
  await view.refresh();
  assert.equal(find(view.document, 'output-speed-chart').parentElement.className, 'opacity-60');
  await view.change('last_7_days');
  later.resolve(new Response(null, { status: 503 }));
  await view.settle();
  assert.equal(points(view, 'output-speed').length, daily.days.length);
  assert.equal(view.document.querySelectorAll('[role=alert]').length, 0);
});

test('late session names cannot reappear after logging out and changing API keys', async t => {
  const hours = Promise.withResolvers();
  const titles = Promise.withResolvers();
  const view = await dashboard(t, { headers: { 'x-api-key': 'old' }, respond(url, headers) {
    if (headers.get('x-api-key') !== 'old') return;
    if (url.pathname.endsWith('/hourly')) return hours.promise;
    if (url.pathname.endsWith('/__session-titles')) return titles.promise;
  } });
  view.document.body.innerHTML = '<form><input type="password"></form>';
  await view.settle();
  assert.ok(view.calls.slice(-2).every(call => call.init.signal.aborted));
  await view.login({ 'x-api-key': 'new' });
  hours.resolve(hourlySummary({ 5: { old: 100 } }));
  titles.resolve({ 'thread-1': 'old data' });
  await view.settle();
  assert.doesNotMatch(view.document.body.textContent, /old data|old: 100/);
  assert.equal(view.cells[0], 'Local <test> title');
  assert.equal(view.calls.at(-1).headers.get('x-api-key'), 'new');
});

test('isolated keys keep native daily trends, never load titles or hours and discard in-flight local data', async t => {
  let isolated = false;
  const hours = Promise.withResolvers();
  const view = await dashboard(t, { respond(url) {
    if (url.pathname.endsWith('/hourly')) return hours.promise;
    if (isolated) return Response.json(nativeReply(url), { headers: { 'x-api-key-usage-isolated': 'true' } });
  } });
  isolated = true;
  const count = view.calls.length;
  await view.refresh();
  hours.resolve(hourlySummary({ 0: { secret: 100 } }));
  await view.settle();
  assert.equal(points(view, 'output-speed').length, 0);
  assert.equal(view.cells[0], 'thread-1');
  assert.match(find(view.document, 'output-speed-panel').textContent, /isolated/);
  await view.change('last_7_days');
  assert.equal(points(view, 'output-speed').length, daily.days.length);
  assert.equal(points(view, 'cost').length, daily.days.length);
  assert.deepEqual(view.paths.slice(count), ['/token-usage', ...rows, '/token-usage/daily', ...rows]);
});

test('an isolation change hides the previous daily plot immediately and rejects a late global report', async t => {
  let isolated = false;
  const pending = Promise.withResolvers();
  const view = await dashboard(t, { query: '?period=week', respond(url) {
    if (!isolated) return;
    if (url.pathname.endsWith('/daily')) return pending.promise;
    return Response.json(nativeReply(url), { headers: { 'x-api-key-usage-isolated': 'true' } });
  } });
  assert.equal(points(view, 'cost').length, 3);
  isolated = true;
  await view.refresh();
  assert.equal(points(view, 'cost').length, 0);
  assert.equal(view.cells[0], 'thread-1');
  pending.resolve(Response.json(daily, { headers: { 'x-api-key-usage-isolated': 'false' } }));
  await view.settle();
  assert.equal(points(view, 'cost').length, 0);
  assert.equal(points(view, 'output-speed').length, 0);
});

test('new server-side filters never silently reuse an unfiltered hourly plot', async t => {
  const view = await dashboard(t, { admin: true, respond(url) {
    if (url.pathname.endsWith('hourly') && url.searchParams.has('project')) return new Response(null, { status: 400 });
  } });
  assert.equal(points(view, 'output-speed').length, 24);
  await view.refresh({ project: 'unrecognized' });
  const hours = view.calls.findLast(call => call.url.pathname.endsWith('hourly'));
  assert.equal(hours.url.searchParams.get('project'), 'unrecognized');
  assert.equal(points(view, 'output-speed').length, 0);
  assert.equal(view.document.querySelectorAll('table').length, 2);
});

test('admin hours follow the active key and upstream credential even when the previous response is delayed', async t => {
  let blocked;
  const view = await dashboard(t, { admin: true, headers: { 'x-api-key': 'admin' }, respond(url) {
    if (blocked && url.pathname === '/admin/token-usage') return blocked.promise;
  } });
  assert.equal(points(view, 'output-speed').length, 24);
  const old = blocked = Promise.withResolvers();
  await view.refresh({ api_key_id: 'first' });
  assert.equal(points(view, 'output-speed').length, 0);
  blocked = null;
  const filter = { api_key_id: 'second', upstream_provider: 'github-copilot', upstream_credential: 'fixture account' };
  await view.refresh(filter);
  old.resolve(nativeReply(new URL('http://localhost/token-usage')));
  await view.settle();
  const lastHour = view.calls.findLast(call => call.url.pathname.endsWith('/hourly'));
  assert.deepEqual(Object.fromEntries(lastHour.url.searchParams), { period: 'today', ...filter });
  assert.ok(view.calls.every(call => call.url.pathname.startsWith('/admin/') && call.headers.get('x-api-key') === 'admin'));
  assert.equal(view.cells[0], 'Local <test> title');
});

test('admin time range survives reload and preserves other URL parameters', async t => {
  const view = await dashboard(t, { admin: true, query: '?keep=1&period=-34D' });
  assert.equal(view.window.location.search, '?keep=1&period=-34day');
  await view.change('last_7_days');
  assert.equal(view.window.location.search, '?keep=1&period=last_7_days');
  const reloaded = await dashboard(t, { admin: true, query: view.window.location.search });
  assert.equal(reloaded.period.value, 'last_7_days');
  assert.equal(points(reloaded, 'cost').length, daily.days.length);
});

test('a failed chart clears stale values while native controls and other usage remain available', async t => {
  let failed = '';
  const view = await dashboard(t, { respond(url) {
    if (failed && url.pathname.endsWith(failed)) return new Response(null, { status: 503 });
  } });
  failed = '/hourly';
  await view.refresh();
  assert.equal(points(view, 'output-speed').length, 0);
  assert.match(find(view.document, 'output-speed-panel').textContent, /Unable to load/);
  assert.equal(view.cells[0], 'Local <test> title');
  await view.change('last_7_days');
  assert.equal(points(view, 'cost').length, daily.days.length);
  failed = '/daily';
  await view.refresh();
  assert.equal(points(view, 'cost').length, 0);
  assert.equal(view.document.querySelectorAll('table').length, 2);
  await view.change('today');
  assert.equal(points(view, 'output-speed').length, 24);
});

test('malformed hourly data leaves titles and controls usable, then recovers on refresh', async t => {
  let corrupt = true;
  const view = await dashboard(t, { respond(url) {
    if (corrupt && url.pathname.endsWith('/hourly')) return { hours: [null] };
  } });
  assert.equal(points(view, 'output-speed').length, 0);
  assert.equal(view.cells[0], 'Local <test> title');
  corrupt = false;
  await view.refresh();
  assert.equal(points(view, 'output-speed').length, 24);
});

test('renamed and missing DOM anchors do not damage the native view or duplicate panels', async t => {
  const view = await dashboard(t, { query: '?period=week' });
  const { document } = view;
  const section = document.getElementById('token-usage-breakdown');
  section.id = 'new-tables';
  document.querySelector('main').append(section);
  await view.settle();
  assert.equal(document.querySelectorAll('[data-cip-trends]').length, 1);
  assert.equal(section.previousElementSibling.dataset.cipTrends, '');
  section.remove();
  await view.settle();
  assert.equal(document.querySelectorAll('[data-cip-trends]').length, 0);
  assert.equal(view.cells[0], 'Local <test> title');
  await view.change('today');
  assert.equal(view.period.value, 'today');
  assert.ok(document.getElementById('native-trend'));
  document.body.innerHTML = '<main><h1>New dashboard</h1></main>';
  await view.refresh();
  assert.equal(document.body.innerHTML, '<main><h1>New dashboard</h1></main>');
});
