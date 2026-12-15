import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { parseRelativeDayPeriod, UsageRangeError } from '../src/usage-range.mjs';
import { rewriteUsageViewer, UsageViewerError } from '../src/usage-viewer.mjs';
import { groups, hourlySummary, tooltips } from './helpers/usage-trends.mjs';

const original = readFileSync(new URL('./fixtures/usage-viewer.v2.9.15.html', import.meta.url));
// Synthetic measurements in the daily usage response shape.
const dailyFixture = JSON.parse(readFileSync(new URL('./fixtures/usage-daily.json', import.meta.url)));
const viewerConfig = { host: '127.0.0.1', port: 43000 };
const html = rewriteUsageViewer(original, viewerConfig).toString();
const tokenUsagePaths = ['/token-usage', '/token-usage/daily', '/token-usage/events', '/token-usage/sessions'];

async function dashboardPage(path, source = html, initialDaily = null, initialHourly = hourlySummary(), options = {}) {
  const requests = [];
  const requestHeaders = [];
  const titleRequests = [];
  const history = { pushed: [], replaced: [] };
  const elements = new Map();
  class Element {
    constructor(id = '', attributes = {}) {
      Object.assign(this, { id, value: '', innerHTML: '', style: {}, dataset: {}, attributes,
        classList: { toggle() {} }, listeners: new Map() });
    }
    setAttribute(name, value) { this.attributes[name] = value; }
    getAttribute(name) { return this.attributes[name] ?? null; }
    hasAttribute(name) { return Object.hasOwn(this.attributes, name); }
    matches(selector) { return Object.hasOwn(this.attributes, selector.slice(1, -1)); }
    closest(selector) { return this.matches(selector) ? this : null; }
    addEventListener(type, handler) {
      this.listeners.set(type, [...this.listeners.get(type) || [], handler]);
    }
    dispatch(type, event = {}) {
      for (const handler of this.listeners.get(type) || []) handler(event);
    }
  }
  class HTMLSelectElement extends Element {}
  const element = (id) => {
    const node = id === 'token-usage-period' ? new HTMLSelectElement(id) : new Element(id);
    elements.set(id, node);
    return node;
  };
  for (const id of ['endpoint-form', 'endpoint-url', 'x-api-key', 'token-usage-period', 'content-area',
    'page-tabs', 'usage-tab', 'subscriptions-tab', 'models-tab', 'token-usage-period-field', 'fetch-button']) element(id);
  elements.get('fetch-button').querySelector = () => ({ textContent: '' });
  for (const tab of ['usage', 'subscriptions', 'models']) elements.get(`${tab}-tab`).dataset.tab = tab;
  const content = elements.get('content-area');
  let markup = '';
  let fullRenders = 0;
  Object.defineProperty(content, 'innerHTML', {
    get: () => markup,
    set(html) { markup = html; fullRenders++; },
  });
  content.querySelector = selector => {
    if (selector === '[data-credits-summary]') {
      const card = creditsCard(markup);
      return card ? {
        getAttribute: () => card.match(/data-credits-summary="([^"]*)"/)[1],
        set outerHTML(html) { markup = markup.replace(card, () => html); },
      } : null;
    }
    assert.ok(['[data-output-speed-panel]', '[data-credits-panel]'].includes(selector));
    const panel = selector === '[data-credits-panel]' ? creditsPanel(markup) : outputSpeedPanel(markup);
    return panel ? { set outerHTML(html) { markup = markup.replace(panel, () => html); } } : null;
  };

  const select = elements.get('token-usage-period');
  const selectHtml = source.match(/<select\s+id="token-usage-period"[\s\S]*?<\/select>/)?.[0];
  assert.ok(selectHtml, 'Fixture must retain the real upstream period select');
  select.options = [...selectHtml.matchAll(/<option value="([^"]+)">([^<]+)<\/option>/g)]
    .map(([, value, textContent]) => ({ value, textContent }));
  let selected = select.options[0].value;
  Object.defineProperty(select, 'value', {
    get: () => selected,
    set(value) { selected = select.options.some((option) => option.value === value) ? value : ''; },
  });
  select.add = (option) => select.options.push(option);

  const storage = new Map();
  const window = {
    location: new URL(path, 'http://127.0.0.1:43000/usage-viewer'),
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
    history: {
      replaceState(_data, _title, url) {
        window.location = new URL(url, window.location);
        history.replaced.push(window.location.href);
      },
      pushState(_data, _title, url) {
        window.location = new URL(url, window.location);
        history.pushed.push(window.location.href);
      },
    },
  };
  const range = { start_ms: 1793635200000, end_ms: 1793721600000, display_label: 'server-resolved date' };
  let daily = initialDaily;
  let dailyGate = null;
  let dailyFailure = null;
  let hourly = initialHourly;
  let hourlyGate = null;
  let hourlyFailure = null;
  const emptyTotals = { costs: [], input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0, request_count: 0, total_nano_aiu: null, total_tokens: 0 };
  let ready;
  const sandbox = {
    URL, URLSearchParams, Error, window, Element, HTMLSelectElement,
    document: {
      addEventListener(type, callback) {
        assert.equal(type, 'DOMContentLoaded');
        ready = callback;
      },
      getElementById(id) {
        assert.ok(elements.has(id), `Unexpected DOM lookup: ${id}`);
        return elements.get(id);
      },
      createElement(tag) {
        assert.equal(tag, 'option');
        return { value: '', textContent: '' };
      },
    },
    fetch: async (input, init) => {
      const url = new URL(input, window.location);
      if (url.pathname === '/__session-titles') {
        titleRequests.push({ url, init });
        return options.fetchTitles(init.headers);
      }
      requests.push(url);
      requestHeaders.push(init?.headers || {});
      if (options.nativeGate && tokenUsagePaths.includes(url.pathname)) await options.nativeGate;
      if (url.searchParams.get('page') === '2' && options.pageGate) await options.pageGate;
      assert.ok(['/usage', '/models', ...tokenUsagePaths, '/token-usage/hourly', '/token-usage/credits']
        .some((path) => url.pathname.endsWith(path)), url.href);
      const headers = new Headers();
      if (options.isolated && !url.pathname.endsWith('/hourly')) headers.set('x-api-key-usage-isolated', 'true');
      if (options.failAggregates && ['/token-usage', '/token-usage/daily'].includes(url.pathname)) {
        throw new Error('Aggregate unavailable');
      }
      if (url.pathname.endsWith('/token-usage/credits')) {
        const payload = await options.fetchCredits?.(url, init.headers) ?? { days: [] };
        return { ok: true, headers, json: async () => payload };
      }
      if (url.pathname.endsWith('/token-usage/hourly')) {
        const payload = structuredClone(hourly);
        const failure = hourlyFailure;
        const pending = hourlyGate;
        hourlyGate = null;
        if (pending) await pending;
        if (failure) throw new Error(failure);
        return { ok: true, headers, json: async () => payload };
      }
      if (url.pathname === '/token-usage/daily') {
        if (dailyGate) await dailyGate;
        if (dailyFailure) throw new Error(dailyFailure);
      }
      const empty = {
        range, totals: emptyTotals, byModel: [], days: [], items: [],
        page: Number(url.searchParams.get('page') || 1), total: 0, total_pages: 1,
      };
      if (options.sessions && /\/(events|sessions)$/.test(url.pathname)) {
        empty.items = options.sessions.map((id) => ({ ...emptyTotals, model: id, session_id: id }));
      }
      const payload = url.pathname === '/usage' ? { quota_snapshots: {} } : url.pathname === '/models' ? { data: [] }
        : url.pathname.endsWith('/token-usage') && options.summary ? options.summary
        : url.pathname === '/token-usage/daily' && daily ? daily : empty;
      return { ok: true, headers, json: async () => payload };
    },
    console: { warn() {}, error() {} },
  };
  const upstreamScript = source.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  const startApp = /\binit\s*\(\s*\)\s*;(?=\s*\}\s*\)\s*;?\s*$)/;
  assert.ok(startApp.test(upstreamScript), 'Fixture must execute the real upstream init');
  const instrumented = upstreamScript.replace(startApp, `
        globalThis.viewer = {
          state, normalizePeriod, getSelectedPeriod, syncUrlState, resolveUsageUrl, deriveEndpointUrl,
          buildTokenUsageSummaryUrl, buildTokenUsageDailyUrl, buildTokenUsageEventsUrl,
          fetchTokenUsageEventsPage, fetchTokenUsageSessionsPage,
          renderTokenUsageRangeText, renderError, escapeHtml, getCostAmount, render,
        };
        init();`);
  runInNewContext(instrumented, sandbox);
  ready();
  const settle = () => new Promise(setImmediate);
  await settle();
  return {
    requests, requestHeaders, titleRequests, history, select, viewer: sandbox.viewer,
    get state() { return sandbox.viewer.state; },
    get url() { return window.location; },
    get rendered() { return elements.get('content-area').innerHTML; },
    get fullRenders() { return fullRenders; },
    get periodHidden() { return elements.get('token-usage-period-field').hidden; },
    setDaily(data) { daily = structuredClone(data); dailyFailure = null; },
    setHourly(data) { hourly = structuredClone(data); hourlyFailure = null; },
    failHourly(message) { hourlyFailure = message; },
    pauseHourly() {
      let release;
      hourlyGate = new Promise((resolve) => { release = resolve; });
      return async () => {
        release();
        await settle();
      };
    },
    pauseDaily() {
      let release;
      dailyGate = new Promise((resolve) => { release = resolve; });
      return async (error = null) => {
        dailyFailure = error;
        dailyGate = null;
        release();
        await settle();
      };
    },
    changeTrendModel(model) {
      const target = new HTMLSelectElement('', { 'data-token-usage-trend-model': '' });
      target.value = model;
      elements.get('content-area').dispatch('change', { target });
    },
    clickTrendMetric(metric) {
      const target = new Element('', { 'data-trend-metric': metric });
      elements.get('content-area').dispatch('click', { target });
    },
    clickNewChartDay(date, chart = 'output-speed') {
      const target = new Element('', { [`data-${chart}-day`]: date });
      elements.get('content-area').dispatch('click', { target });
    },
    clickModelMetric(model, chart = 'output-speed') {
      const target = new Element('', model === null ? { [`data-${chart}-all`]: '' } : { [`data-${chart}-metric`]: model });
      elements.get('content-area').dispatch('click', { target });
    },
    clickCostTotal() {
      elements.get('content-area').dispatch('click', { target: new Element('', { 'data-cost-total': '' }) });
    },
    async selectTab(tab) {
      elements.get('page-tabs').dispatch('click', { target: { closest(selector) {
        assert.equal(selector, '[data-tab]');
        return elements.get(`${tab}-tab`);
      } } });
      await settle();
      assert.equal(elements.get(`${tab}-tab`).attributes['aria-selected'], 'true');
    },
    async selectPeriod(period) {
      select.value = period;
      select.dispatch('change');
      await settle();
    },
    setEndpoint(endpoint) {
      elements.get('endpoint-url').value = endpoint;
      elements.get('endpoint-url').dispatch('change');
    },
    typeEndpoint(endpoint) {
      elements.get('endpoint-url').value = endpoint;
      elements.get('endpoint-url').dispatch('input');
    },
    setCredential(value) {
      elements.get('x-api-key').value = value;
      elements.get('x-api-key').dispatch('input');
    },
    async submit() {
      elements.get('endpoint-form').dispatch('submit', { preventDefault() {} });
      await settle();
    },
  };
}

function assertTokenUsageRequests(requests, period, paths = tokenUsagePaths) {
  if (period !== 'today') assert.equal(requests.some((url) => url.pathname.endsWith('/token-usage/hourly')), false);
  const tokenRequests = requests.filter((url) => tokenUsagePaths.includes(url.pathname));
  assert.deepEqual(tokenRequests.map((url) => url.pathname).sort(), [...paths].sort());
  for (const url of tokenRequests) {
    assert.equal(url.searchParams.get('period'), period, url.href);
    const paginated = url.pathname.endsWith('/events') || url.pathname.endsWith('/sessions');
    assert.deepEqual([...url.searchParams.keys()].sort(), paginated ? ['page', 'page_size', 'period'] : ['period']);
  }
  for (const url of requests) {
    assert.equal(url.searchParams.has('from'), false, url.href);
    assert.equal(url.searchParams.has('to'), false, url.href);
  }
}

test('the dashboard renders matched session IDs as escaped titles in session and event rows', async () => {
  const view = await dashboardPage('?period=-1d&endpoint=/usage', html, dailyFixture, undefined, {
    sessions: ['thread-a', 'thread-b', 'unknown'],
    fetchTitles: async () => Response.json({ 'thread-a': 'thread-b', 'thread-b': '<script>标题</script>' }),
  });
  assertTokenUsageRequests(view.requests, '-1day');
  assertTrendPanelOrder(view.rendered);
  assert.equal(view.titleRequests.length, 1);
  assert.equal((view.rendered.match(/title="thread-a">thread-b<\/td>/g) ?? []).length, 2);
  assert.equal((view.rendered.match(/title="thread-b">&lt;script&gt;标题&lt;\/script&gt;<\/td>/g) ?? []).length, 2);
  // The model column of the event table can contain the same string as a session ID.
  assert.match(view.rendered, /title="thread-a">thread-a<\/td>/);
  assert.match(view.rendered, /title="unknown">unknown<\/td>/);
  await view.selectPeriod('today');
  assert.equal(view.requests.filter((url) => url.pathname.endsWith('/hourly')).length, 1);
  assert.match(outputSpeedPanel(view.rendered), /data-output-speed-chart/);
});

test('session titles use the current same-origin credential and ignore late responses from another account', async () => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const view = await dashboardPage('?period=today&endpoint=/usage', html, dailyFixture, undefined, {
    sessions: ['session-id'],
    fetchTitles: async (headers) => headers.authorization === 'Bearer second'
      ? Response.json({ 'session-id': 'second account' }) : pending,
  });
  assert.match(view.rendered, /title="session-id">session-id<\/td>/);
  view.setCredential('Bearer second');
  await view.submit();
  assert.equal(view.titleRequests.at(-1).init.headers.authorization, 'Bearer second');
  assert.match(view.rendered, /title="session-id">second account<\/td>/);
  release(Response.json({ 'session-id': 'first account' }));
  await new Promise(setImmediate);
  assert.doesNotMatch(view.rendered, /first account/);
  const titleCount = view.titleRequests.length;
  view.setEndpoint('https://another.test/usage');
  view.setCredential('Bearer other-origin');
  await view.submit();
  assert.equal(view.titleRequests.length, titleCount);
  assert.doesNotMatch(view.rendered, /first account|second account/);
  assert.match(view.rendered, /title="session-id">session-id<\/td>/);
});

test('unavailable titles leave raw session IDs usable and can recover on refresh', async () => {
  let response = () => { throw new Error('offline'); };
  const view = await dashboardPage('?period=today&endpoint=/usage', html, dailyFixture, undefined, {
    sessions: ['thread-id'], fetchTitles: async () => response(),
  });
  for (const unavailable of [() => new Response(null, { status: 403 }), () => new Response('invalid JSON')]) {
    assert.match(view.rendered, /title="thread-id">thread-id<\/td>/);
    response = unavailable;
    await view.submit();
  }
  assert.match(view.rendered, /title="thread-id">thread-id<\/td>/);
  response = () => Response.json({ 'thread-id': 'recovered' });
  await view.submit();
  assert.match(view.rendered, /title="thread-id">recovered<\/td>/);
});

test('editing an external endpoint back to the proxy does not send its still-visible key to the title endpoint', async () => {
  const view = await dashboardPage('?period=today&endpoint=https://another.test/usage', html, dailyFixture, undefined, {
    sessions: ['thread-a'], fetchTitles: async () => Response.json({ 'thread-a': 'local title' }),
  });
  view.setCredential('Bearer external');
  await view.submit();
  view.typeEndpoint('/usage');
  assert.equal(view.titleRequests.length, 0);
  await view.submit();
  assert.equal(view.titleRequests.length, 1);
  assert.equal(view.titleRequests[0].init.headers.authorization, undefined);
});

test('editing a connection clears usage immediately and discards late refresh and pagination results', async () => {
  for (const edit of ['credential', 'endpoint']) {
    const options = { sessions: ['previous-session'], fetchTitles: async () => Response.json({}) };
    const view = await dashboardPage('?period=today&endpoint=/usage',
      html, dailyFixture, hourlySummary({ 12: { previous: 13 } }), options);
    assert.match(view.rendered, /previous: 13/);
    const finishRefresh = view.pauseHourly();
    await view.submit();
    let finishPages;
    options.pageGate = new Promise((resolve) => { finishPages = resolve; });
    const pages = [view.viewer.fetchTokenUsageEventsPage(2), view.viewer.fetchTokenUsageSessionsPage(2)];
    const count = view.requests.length;
    if (edit === 'credential') view.setCredential('Bearer changed');
    else view.typeEndpoint('/another/usage');
    const assertCleared = () => {
      for (const field of ['tokenUsageSummary', 'tokenUsageDailySummary', 'tokenUsageHourlySummary', 'tokenUsageEventsPage', 'tokenUsageSessionsPage']) {
        assert.equal(view.state[field], null, field);
      }
      assert.doesNotMatch(view.rendered, /previous: 13|previous-session/);
    };
    assertCleared();
    finishPages();
    await Promise.all(pages);
    await finishRefresh();
    assertCleared();
    assert.equal(view.requests.length, count, 'a stale refresh must not start another sessions request');
    await view.submit();
    assert.match(view.rendered, /previous: 13/);
  }
});

test('a late global hourly response cannot restore data after upstream key isolation takes effect', async () => {
  const options = { sessions: ['private-session'], fetchTitles: async () => Response.json({ 'private-session': 'old title' }) };
  const globalHourly = hourlySummary({ 12: { 'global-model': 877 } });
  const view = await dashboardPage('?period=today&endpoint=/usage', html, dailyFixture, globalHourly, options);
  assert.match(view.rendered, /title="private-session">old title<\/td>/);
  assert.match(outputSpeedPanel(view.rendered), /global-model: 877/);
  options.isolated = true;
  const release = view.pauseHourly();
  await view.submit();
  const titleCount = view.titleRequests.length;
  assert.equal(view.state.isolateApiKeyUsage, true);
  await release();
  assert.equal(view.state.isolateApiKeyUsage, true);
  assert.equal(view.titleRequests.length, titleCount);
  assert.doesNotMatch(view.rendered, /old title/);
  assert.match(view.rendered, /title="private-session">private-session<\/td>/);
  assert.equal(view.state.tokenUsageHourlySummary, null);
  assert.match(outputSpeedPanel(view.rendered), /unavailable for isolated API keys/i);
  assert.doesNotMatch(outputSpeedPanel(view.rendered), /global-model|data-output-speed-chart/);

  view.failHourly('upstream denied this key');
  await view.submit();
  assert.match(outputSpeedPanel(view.rendered), /upstream denied this key/);
  options.isolated = false;
  view.setHourly(globalHourly);
  await view.submit();
  assert.match(outputSpeedPanel(view.rendered), /global-model: 877/);
});

test('pinned upstream page reproduces fallback to Today before rewriting', async () => {
  const view = await dashboardPage('?period=-1%20Day&endpoint=%2Fusage', original.toString());
  assert.equal(view.state.tokenUsagePeriod, 'today');
  assert.equal(view.select.value, 'today');
  assertTokenUsageRequests(view.requests, 'today');
});

test('arbitrary relative days and accepted spellings survive upstream initialization and fetch builders', async () => {
  for (const day of [1, 2, 10, 11, 34, 365, 20000]) {
    for (const suffix of ['d', 'D', ' d', '_D', 'day', ' Day', '_DAY']) {
      const period = `-${day}${suffix}`;
      const canonical = `-${day}day`;
      assert.equal(parseRelativeDayPeriod(period), canonical, period);
      const view = await dashboardPage(`?period=${encodeURIComponent(period)}&endpoint=%2Fusage`);
      assert.equal(view.state.tokenUsagePeriod, canonical, period);
      assert.equal(view.select.value, canonical, period);
      assert.equal(view.url.searchParams.get('period'), canonical, period);
      assert.equal(view.select.options.filter((option) => option.value === canonical).length, 1);
      assert.equal(view.select.options.find((option) => option.value === canonical).textContent, `-${day} Day`);
      assertTokenUsageRequests(view.requests, canonical);
    }
  }
});

test('plus decoding, select changes, form refresh, tabs, pagination and reload retain an arbitrary relative period', async () => {
  const view = await dashboardPage('?period=-34+D&endpoint=%2Fusage&other=keep#fragment');
  assert.equal(view.url.searchParams.get('period'), '-34day');
  assert.equal(view.history.replaced.length, 1);
  assert.equal(view.history.pushed.length, 0);

  view.requests.length = 0;
  await view.selectPeriod('this_week');
  assert.equal(view.state.tokenUsagePeriod, 'this_week');
  assert.equal(view.url.searchParams.get('period'), 'this_week');
  assertTokenUsageRequests(view.requests, 'this_week');
  assert.equal(view.requests.some((url) => url.pathname === '/usage'), false);

  view.requests.length = 0;
  await view.selectPeriod('-34day');
  assert.equal(view.select.value, '-34day');
  assertTokenUsageRequests(view.requests, '-34day');
  assert.equal(view.url.searchParams.get('period'), '-34day');
  assert.equal(view.url.searchParams.get('other'), 'keep');
  assert.equal(view.url.hash, '#fragment');
  assert.equal(view.history.pushed.length, 2);

  view.requests.length = 0;
  await view.submit();
  assertTokenUsageRequests(view.requests, '-34day');
  assert.equal(view.requests.filter((url) => url.pathname === '/usage').length, 0,
    'copilot-api loads account allowances separately in the Subscriptions tab');

  view.requests.length = 0;
  await view.selectTab('models');
  assert.equal(view.state.activeTab, 'models');
  assert.equal(view.periodHidden, true);
  assert.deepEqual(view.requests.map((url) => url.pathname), ['/models']);
  assert.equal(view.state.tokenUsagePeriod, '-34day');
  assert.equal(view.select.value, '-34day');
  assert.equal(view.url.searchParams.get('period'), '-34day');
  view.requests.length = 0;
  await view.submit();
  assert.deepEqual(view.requests.map((url) => url.pathname), ['/models']);
  assert.equal(view.url.searchParams.get('period'), '-34day');
  await view.selectTab('usage');
  assert.equal(view.state.activeTab, 'usage');
  assert.equal(view.periodHidden, false);
  assert.equal(view.state.tokenUsagePeriod, '-34day');
  assert.equal(view.select.value, '-34day');
  assert.equal(view.url.searchParams.get('period'), '-34day');
  assert.match(view.rendered, /server-resolved date/);

  view.requests.length = 0;
  await view.viewer.fetchTokenUsageEventsPage(2);
  await view.viewer.fetchTokenUsageSessionsPage(2);
  assertTokenUsageRequests(view.requests, '-34day', ['/token-usage/events', '/token-usage/sessions']);
  assert.deepEqual(view.requests.map((url) => url.searchParams.get('page')), ['2', '2']);

  const reloaded = await dashboardPage(view.url.href);
  assert.equal(reloaded.state.tokenUsagePeriod, '-34day');
  assert.equal(reloaded.select.value, '-34day');
  assertTokenUsageRequests(reloaded.requests, '-34day');
});

test('relative URLs without an endpoint retain the selected option until the user refreshes', async () => {
  const view = await dashboardPage('?period=-10_Day');
  assert.equal(view.state.tokenUsagePeriod, '-10day');
  assert.equal(view.select.value, '-10day');
  assert.equal(view.url.searchParams.get('period'), '-10day');
  assert.equal(view.requests.length, 0);
  await view.submit();
  assertTokenUsageRequests(view.requests, '-10day');
  assert.equal(view.requests.find((url) => url.pathname === '/token-usage').origin, 'http://127.0.0.1:43000');
});

test('default usage and titles stay on the page loopback alias, and explicit cross-origin endpoints keep their own credentials', async () => {
  for (const [page, endpoint, expectedOrigin, titles] of [
    ['http://localhost:43000', '', 'http://localhost:43000', true],
    ['http://[::1]:43000', '', 'http://[::1]:43000', true],
    ['http://localhost:43001', '', 'http://127.0.0.1:43000', false],
    ['http://example.test:43000', '', 'http://127.0.0.1:43000', false],
    ['http://localhost:43000', '?endpoint=http://127.0.0.1:43000/usage', 'http://127.0.0.1:43000', false],
  ]) {
    const view = await dashboardPage(page + '/usage-viewer' + endpoint, html, dailyFixture, undefined, {
      sessions: ['thread-a'], fetchTitles: async () => Response.json({ 'thread-a': 'local title' }),
    });
    view.setCredential('Bearer dashboard-test');
    await view.submit();
    assert.ok(view.requests.every((url) => url.origin === expectedOrigin));
    if (titles) {
      assert.equal(view.titleRequests.at(-1).url.origin, page);
      assert.equal(view.titleRequests.at(-1).init.headers.authorization, 'Bearer dashboard-test');
      assert.match(view.rendered, /title="thread-a">local title<\/td>/);
    } else {
      assert.equal(view.titleRequests.length, 0);
      assert.match(view.rendered, /title="thread-a">thread-a<\/td>/);
    }
  }
});

test('built-in periods and legacy aliases keep their upstream selection and request behavior', async () => {
  for (const [period, canonical] of [
    ['today', 'today'], ['this_week', 'this_week'], ['last_7_days', 'last_7_days'],
    ['this_month', 'this_month'], ['last_30_days', 'last_30_days'], ['lifetime', 'lifetime'],
    ['day', 'today'], ['week', 'last_7_days'], ['month', 'last_30_days'],
  ]) {
    const view = await dashboardPage(`?period=${period}&endpoint=%2Fusage`);
    assert.equal(view.state.tokenUsagePeriod, canonical, period);
    assert.equal(view.select.value, canonical, period);
    assertTokenUsageRequests(view.requests, canonical);
  }
});

test('invalid relative selectors and duplicate periods show an error without fetching Today', async () => {
  for (const period of ['-0d', '-0day', '-01d', '-01day', '-1days', '-1  day', '-1__day', '-1-day',
    ' -1day', '-1day ', '-1day\n', '-1\tday', '-1day\0', '-1', '-1.5d', '-1.0day', '-xd',
    '-1e2d', '-1dextra', '-9007199254740992d', `-${'9'.repeat(400)}day`]) {
    assert.throws(() => parseRelativeDayPeriod(period), (error) =>
      error instanceof UsageRangeError && error.status === 400, JSON.stringify(period));
    const view = await dashboardPage(`?period=${encodeURIComponent(period)}&endpoint=%2Fusage`);
    assert.equal(view.requests.length, 0, JSON.stringify(period));
    assert.match(view.state.error, /Relative-day period must be -Nd or -Nday/);
    assert.match(view.rendered, /role="alert"/);
    assert.match(view.rendered, /Relative-day period must be -Nd or -Nday/);
  }
  const duplicate = await dashboardPage('?period=-1Day&period=today&endpoint=%2Fusage');
  assert.equal(duplicate.requests.length, 0);
  assert.match(duplicate.rendered, /period must be specified once/);
});

test('prototype-like period names retain the upstream Today fallback without interrupting initialization', async () => {
  for (const period of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    for (const source of [original.toString(), html]) {
      const view = await dashboardPage(`?period=${period}&endpoint=%2Fusage`, source);
      assert.equal(view.state.tokenUsagePeriod, 'today', period);
      assert.equal(view.select.value, 'today', period);
      assertTokenUsageRequests(view.requests, 'today');
    }
  }
});

test('explicit dates in page and nested endpoint URLs are rejected visibly before fetching', async () => {
  for (const dates of ['from=', 'to=2026-11-03', 'from=2026-11-03&to=2026-11-04', '%66rom=2026-11-03']) {
    for (const query of [
      `period=-1day&endpoint=%2Fusage&${dates}`,
      `period=-1day&endpoint=${encodeURIComponent(`/usage?${dates}`)}`,
    ]) {
      const view = await dashboardPage(`?${query}`);
      assert.equal(view.requests.length, 0, query);
      assert.match(view.rendered, /role="alert"/);
      assert.match(view.rendered, /from and to are not supported/);
    }
  }
  const edited = await dashboardPage('?period=-1day');
  edited.setEndpoint('/usage?to=2026-11-03');
  await edited.submit();
  assert.equal(edited.requests.length, 0);
  assert.match(edited.rendered, /from and to are not supported/);
  assert.throws(() => edited.viewer.deriveEndpointUrl('/usage?from=', 'token-usage'), /from and to are not supported/);
});

test('range text uses the server display label and never labels a pending relative range Today', async () => {
  const view = await dashboardPage('?period=-34d');
  const { renderTokenUsageRangeText } = view.viewer;
  assert.equal(renderTokenUsageRangeText('-34day', { start_ms: 0, end_ms: 1, display_label: '2026-10-01 (-34 Day)' }),
    '2026-10-01 (-34 Day)');
  assert.equal(renderTokenUsageRangeText('-34day', null), '-34day');
  assert.equal(renderTokenUsageRangeText('this_week', null), 'This week');
});

function outputSpeedPanel(rendered) {
  return rendered.match(/<section\b[^>]*data-output-speed-panel[^>]*>[\s\S]*?<\/section>/)?.[0] ?? '';
}

function costPanel(rendered) {
  return rendered.match(/<section\b[^>]*data-cost-panel[^>]*>[\s\S]*?<\/section>/)?.[0] ?? '';
}

function creditsPanel(rendered) {
  return rendered.match(/<section\b[^>]*data-credits-panel[^>]*>[\s\S]*?<\/section>/)?.[0] ?? '';
}

function creditsCard(rendered) {
  return rendered.match(/<div class="metric-card" data-credits-summary=[\s\S]*?class="metric-note">[^<]*<\/div>\s*<\/div>/)?.[0] ?? '';
}

test('every period has one Credits card after USD with measured account totals and explicit coverage', async () => {
  const summary = structuredClone(dailyFixture);
  summary.totals.costs = ['CNY', 'USD', 'EUR'].map(currency => ({ currency, amount: 10 }));
  const history = { days: [
    { date: '2026-11-01', credits: 1234.25, cost_nanos: 99e9 },
    { date: '2026-11-02', credits: 0 },
    { date: '2026-11-03', credits: 1.25 },
  ] };
  const daily = { ...summary, days: history.days.map(({ date }) => ({ date })) };
  const view = await dashboardPage('?period=-34d&endpoint=/usage', html, daily, undefined, {
    summary, fetchCredits: () => structuredClone(history),
  });
  for (const period of ['this_week', 'last_7_days', 'this_month', 'last_30_days', 'lifetime', 'today', '-34day']) {
    const singleDay = period === 'today' || period === '-34day';
    if (singleDay) {
      history.days = [{ date: '2026-11-03', credits: 0, partial: true, from: '11:52', to: '13:30' }];
      view.setDaily({ ...daily, days: daily.days.slice(-1) });
    }
    await view.selectPeriod(period);
    const card = creditsCard(view.rendered);
    assert.equal((view.rendered.match(/data-credits-summary=/g) || []).length, 1, period);
    assert.ok(view.rendered.indexOf('>Cost (USD)<') < view.rendered.indexOf(card));
    assert.ok(view.rendered.indexOf(card) < view.rendered.indexOf('>Cost (EUR)<'));
    assert.match(card, /<span>Credits<\/span>/);
    assert.match(card, singleDay ? />0<\/div>/ : />1,235\.5<\/div>/);
    assert.match(card, singleDay ? /Partial · 11:52–13:30/ : /Current period/);
    assert.equal(view.requests.filter(url => url.pathname.endsWith('/credits') &&
      url.searchParams.get('period') === period).length, period === '-34day' ? 2 : 1);
  }
});

test('Lifetime credits render after the fallback Cost card when both native aggregates fail', async () => {
  const view = await dashboardPage('?period=lifetime&endpoint=/usage', html, null, undefined, {
    failAggregates: true,
    fetchCredits: () => ({ days: [{ date: '2026-11-01', credits: null }, { date: '2026-11-02', credits: 2966 }] }),
  });
  assert.ok(view.state.tokenUsageSummaryError && view.state.tokenUsageDailyError);
  const card = creditsCard(view.rendered);
  assert.ok(view.rendered.includes('>Cost<') && view.rendered.indexOf('>Cost<') < view.rendered.indexOf(card));
  assert.match(card, />2,966<\/div>[\s\S]*Partial · 1\/2 days/);
  assert.equal(tooltips(creditsPanel(view.rendered)).length, 2);
});

test('daily credits compare time-matched USD with the account, including Today and single days', async () => {
  const daily = { ...dailyFixture, days: [
    { date: '2026-11-01', totals: { total_nano_aiu: 42e9, costs: [{ currency: 'USD', amount: 999 }] } },
    { date: '2026-11-02', totals: { total_nano_aiu: null } },
    { date: '2026-11-03', totals: { total_nano_aiu: 0 } },
  ] };
  const history = { days: [
    { date: '2026-11-01', credits: null, cost_nanos: 42e7 },
    { date: '2026-11-02', credits: 0, cost_nanos: null },
    { date: '2026-11-03', credits: 7.5, partial: true, from: '09:23', to: '18:00',
      cost_nanos: 15e7, cancelled_nanos: 1e7 },
  ] };
  const view = await dashboardPage('?period=-1d&endpoint=/usage', html, daily, undefined, {
    fetchCredits: () => history,
  });
  await view.selectPeriod('last_7_days');
  const card = creditsCard(view.rendered);
  assert.match(card, />7\.5<\/div>/);
  assert.match(card, /Partial · 2\/3 days/);
  assert.ok(view.rendered.indexOf('data-credits-panel') > view.rendered.indexOf('data-cost-panel'));
  assert.ok(view.rendered.indexOf('data-credits-panel') < view.rendered.indexOf('Model Breakdown'));
  assert.deepEqual(tooltips(creditsPanel(view.rendered)), [
    '11/01\nGitHub account: — (no samples)\nCopilot USD × 100: 42 ($0.42, full day)',
    '11/02\nGitHub account: 0 ($0.00)\nCopilot USD × 100: —',
    '11/03\nGitHub account: 7.5 (partial 09:23–18:00, $0.075)\nCopilot USD × 100: 15 ($0.15, same interval)\nGap (USD × 100 − GitHub): +7.5\nCancelled (included): 1',
  ]);
  const cost = costPanel(view.rendered);
  const count = view.requests.length;
  view.clickModelMetric('account', 'credits');
  view.clickNewChartDay('2026-11-02', 'credits');
  assert.equal(creditsCard(view.rendered), card);
  assert.match(creditsPanel(view.rendered), /data-credits-values[\s\S]*11\/02[\s\S]*GitHub account: 0/);
  assert.doesNotMatch(tooltips(creditsPanel(view.rendered)).join(), /Copilot USD|Gap/);
  assert.equal(costPanel(view.rendered), cost);
  assert.equal(view.requests.length, count);
  view.setDaily({ ...daily, days: daily.days.slice(-1) });
  history.days = history.days.slice(-1);
  for (const period of ['today', '-1day']) {
    await view.selectPeriod(period);
    const request = view.requests.findLast(url => url.pathname.endsWith('/credits'));
    assert.equal(request.searchParams.get('period'), period);
    assert.deepEqual(tooltips(creditsPanel(view.rendered)), ['11/03\nGitHub account: 7.5 (partial 09:23–18:00, $0.075)']);
    assert.match(creditsPanel(view.rendered), /<circle cx="381"/);
  }
});

test('account reads are independent of native loading, scoped to the connection and discarded after isolation', async () => {
  let release;
  const options = { fetchCredits: () => new Promise(resolve => { release = resolve; }) };
  const view = await dashboardPage('?period=today&endpoint=/usage', html, dailyFixture, undefined, options);
  assert.match(creditsCard(view.rendered), />—<\/div>[\s\S]*Updating/);
  assert.match(creditsPanel(view.rendered), /Updating GitHub account/);
  assert.match(view.rendered, /Model Breakdown/);
  view.setCredential('Bearer new-user');
  options.isolated = true;
  await view.submit();
  release({ days: [{ date: dailyFixture.days[0].date, credits: 123456 }] });
  await new Promise(setImmediate);
  assert.equal(view.state.tokenUsageCredits, null);
  assert.match(creditsCard(view.rendered), />—<\/div>[\s\S]*Unavailable/);
  assert.doesNotMatch(creditsPanel(view.rendered), /123456/);
  assert.match(creditsPanel(view.rendered), /isolated API keys/);
  assert.equal(view.requests.filter(url => url.pathname.endsWith('/credits')).length, 1);
  options.isolated = false;
  options.fetchCredits = () => { throw new Error('<quota error>'); };
  await view.submit();
  assert.match(creditsPanel(view.rendered), /&lt;quota error&gt;/);
  assert.match(creditsCard(view.rendered), />—<\/div>[\s\S]*Unavailable/);
  assert.doesNotMatch(creditsPanel(view.rendered), /<quota error>/);
  assert.equal(view.state.tokenUsageDailyError, null);
  const creditIndex = view.requests.findLastIndex(url => url.pathname.endsWith('/credits'));
  assert.equal(view.requestHeaders[creditIndex].authorization, 'Bearer new-user');
});

function assertTrendPanelOrder(rendered) {
  assert.equal((rendered.match(/data-output-speed-panel/g) || []).length, 1);
  assert.equal((rendered.match(/data-output-speed-chart/g) || []).length, 1);
  assert.equal((rendered.match(/data-cost-panel/g) || []).length, 1);
  assert.equal((rendered.match(/data-cost-chart/g) || []).length, 1);
  const originalIndex = rendered.indexOf('Token Usage Over Time');
  const speedIndex = rendered.indexOf('data-output-speed-panel');
  const costIndex = rendered.indexOf('data-cost-panel');
  const breakdownIndex = rendered.indexOf('Model Breakdown');
  assert.ok(originalIndex >= 0 && speedIndex > originalIndex && costIndex > speedIndex && costIndex < breakdownIndex);
  for (const panel of [outputSpeedPanel(rendered), costPanel(rendered)]) {
    assert.doesNotMatch(panel, /data-trend-day|data-trend-metric|data-token-usage-trend-model/);
    assert.match(panel, /xl:grid-cols-\[minmax\(0,1fr\)_304px\]/);
    assert.match(panel, /class="w-full h-56"/);
    assert.match(panel, /viewBox="0 0 720 220"/);
    assert.match(panel, /<aside class="panel(?: min-w-0)?">/);
    assert.match(panel, />Filters</);
    assert.match(panel, />Metric</);
    assert.doesNotMatch(panel, /<select|>Model</);
  }
}

test('real dashboard render flow places independent speed and cost panels after the original for native and relative periods', async () => {
  for (const period of ['this_week', 'last_7_days', 'this_month', 'last_30_days', 'lifetime', '-1d', '-34day']) {
    const view = await dashboardPage(`?period=${period}&endpoint=%2Fusage`, html, dailyFixture);
    assertTrendPanelOrder(view.rendered);
    assert.match(creditsCard(view.rendered), />—<\/div>[\s\S]*No samples/);
    const panel = outputSpeedPanel(view.rendered);
    assert.match(panel, /data-output-speed-model="model-alpha"/);
    assert.match(panel, /data-output-speed-model="model-beta"/);
    assert.doesNotMatch(panel, /data-output-speed-model="(?:All|__all__)"/);
    assert.match(panel, /model-alpha: —/);
    assert.match(panel, /model-beta: 0/);
    assert.match(panel, /model-beta: 1000000/);
    const cost = costPanel(view.rendered);
    assert.match(cost, /Cost \(USD\)/);
    assert.match(cost, /data-cost-model="model-alpha"/);
    assert.match(cost, /data-cost-model="model-beta"/);
    assert.doesNotMatch(cost, /data-cost-model="(?:All|__all__)"/);
    assert.match(cost, /model-alpha: 0\.000000001/);
    assert.match(cost, /model-alpha: —/);
    assert.match(cost, /model-beta: 0/);
    assert.match(cost, /model-beta: —/, 'An EUR-only day cannot be interpreted as');
    assert.match(cost, /model-beta: 0\.00004/);
    assert.doesNotMatch(cost, /EUR/);
  }
  const today = await dashboardPage('?period=today&endpoint=%2Fusage', html, dailyFixture);
  assert.match(today.rendered, /data-output-speed-chart/);
  assert.doesNotMatch(today.rendered, /Token Usage Over Time|data-cost-panel/);
});

test('model table and daily and hourly charts use upstream output speed', async () => {
  const byModel = [
    { model: 'astra', average_first_token_ms: 16000, output_tokens_per_second: 2750.1 },
    { model: 'missing', average_first_token_ms: 16000, output_tokens_per_second: null },
  ];
  const daily = { ...dailyFixture, byModel, days: [{ ...dailyFixture.days[0], byModel }] };
  const hourly = hourlySummary({ 16: { astra: 2662.14, missing: null } });
  const path = '?endpoint=/usage&period=this_week';
  const native = await dashboardPage(path, original.toString(), daily, hourly, { summary: daily });
  const view = await dashboardPage(path, html, daily, hourly, { summary: daily });
  const modelTable = rendered => rendered.match(/<table class="data-table breakdown-table[^>]*>[\s\S]*?<\/table>/)?.[0];
  const assertTable = () => {
    const table = modelTable(view.rendered);
    assert.equal(table, modelTable(native.rendered));
    assert.match(table, />Output speed<\/th>/);
    assert.match(table, /16\.00 s<\/td>\s*<td[^>]*>2750\.1 tok\/s<\/td>/);
    assert.match(table, /16\.00 s<\/td>\s*<td[^>]*>—<\/td>/);
  };
  assertTable();
  assert.deepEqual(tooltips(outputSpeedPanel(view.rendered)), ['11/01\nastra: 2750.1\nmissing: —']);
  await native.selectPeriod('today');
  await view.selectPeriod('today');
  assertTable();
  assert.equal(tooltips(outputSpeedPanel(view.rendered))[16], '16:00\nastra: 2662.14\nmissing: —');
});

test('actual upstream model and metric handlers re-render without filtering either new panel', async () => {
  const view = await dashboardPage('?period=last_7_days&endpoint=%2Fusage', html, dailyFixture);
  const firstRender = view.rendered;
  const panel = outputSpeedPanel(firstRender);
  const cost = costPanel(firstRender);
  view.requests.length = 0;
  view.changeTrendModel('model-beta');
  assert.equal(view.state.tokenUsageTrendModel, 'model-beta');
  assert.notEqual(view.rendered, firstRender, 'Original model selector must actually render');
  assert.equal(outputSpeedPanel(view.rendered), panel);
  assert.equal(costPanel(view.rendered), cost);
  assertTrendPanelOrder(view.rendered);
  const modelRender = view.rendered;
  view.clickTrendMetric('input_tokens');
  assert.equal(view.state.tokenUsageTrendMetric, 'input_tokens');
  assert.notEqual(view.rendered, modelRender, 'Original metric buttons must actually render');
  assert.equal(outputSpeedPanel(view.rendered), panel);
  assert.equal(costPanel(view.rendered), cost);
  assertTrendPanelOrder(view.rendered);
  const selectedDay = view.state.tokenUsageTrendDay;
  for (const chart of ['output-speed', 'cost']) {
    view.clickNewChartDay('2026-11-01', chart);
    assert.equal(view.state.tokenUsageTrendDay, selectedDay, `${chart} hover areas cannot invoke the original day selection`);
  }
  assert.equal(view.requests.length, 0, 'Chart filters do not fetch or alter the shared period');
});

test('model metric and day clicks update only their own chart without fetching', async () => {
  const view = await dashboardPage('?period=last_7_days&endpoint=%2Fusage', html, dailyFixture);
  const originalMetric = view.state.tokenUsageTrendMetric;
  const originalDay = view.state.tokenUsageTrendDay;
  const firstCost = costPanel(view.rendered);
  view.requests.length = 0;
  view.clickModelMetric('model-alpha');
  assert.match(outputSpeedPanel(view.rendered), /data-output-speed-model="model-alpha"/);
  assert.doesNotMatch(outputSpeedPanel(view.rendered), /data-output-speed-model="model-beta"/);
  assert.equal(costPanel(view.rendered), firstCost);
  view.clickNewChartDay('2026-11-01');
  assert.match(outputSpeedPanel(view.rendered), /data-output-speed-values[^>]*>[\s\S]*?11\/01/);
  const selectedSpeed = outputSpeedPanel(view.rendered);
  view.clickModelMetric('model-beta', 'cost');
  assert.match(costPanel(view.rendered), /data-cost-model="model-beta"/);
  assert.doesNotMatch(costPanel(view.rendered), /data-cost-model="model-alpha"/);
  view.clickNewChartDay('2026-11-02', 'cost');
  assert.match(costPanel(view.rendered), /data-cost-values[^>]*>[\s\S]*?11\/02/);
  assert.equal(outputSpeedPanel(view.rendered), selectedSpeed);
  assert.equal(view.state.tokenUsageTrendMetric, originalMetric);
  assert.equal(view.state.tokenUsageTrendDay, originalDay);
  view.clickModelMetric(null);
  assert.match(outputSpeedPanel(view.rendered), /data-output-speed-model="model-beta"/);
  view.clickModelMetric(null, 'cost');
  assert.match(costPanel(view.rendered), /data-cost-model="model-alpha"/);
  assert.equal(view.requests.length, 0);
});

test('refresh preserves valid model and date choices and falls back when data removes them', async () => {
  const view = await dashboardPage('?period=last_7_days&endpoint=%2Fusage', html, dailyFixture);
  for (const key of ['output-speed', 'cost']) {
    view.clickModelMetric('model-beta', key);
    view.clickNewChartDay('2026-11-01', key);
  }
  await view.submit();
  for (const [key, panel] of [['output-speed', outputSpeedPanel], ['cost', costPanel]]) {
    assert.doesNotMatch(panel(view.rendered), new RegExp(`data-${key}-model="model-alpha"`));
    assert.match(panel(view.rendered), new RegExp(`data-${key}-values[^>]*>[\\s\\S]*?11/01`));
  }
  const changed = structuredClone(dailyFixture);
  changed.byModel = changed.byModel.filter((row) => row.model !== 'model-beta');
  changed.days = changed.days.slice(1).map((day) => ({ ...day, byModel: day.byModel.filter((row) => row.model !== 'model-beta') }));
  view.setDaily(changed);
  await view.submit();
  for (const [key, panel] of [['output-speed', outputSpeedPanel], ['cost', costPanel]]) {
    const body = panel(view.rendered);
    assert.match(body, new RegExp(`data-${key}-model="model-alpha"`));
    assert.doesNotMatch(body, /model-beta/);
    assert.doesNotMatch(body.match(new RegExp(`data-${key}-values[^>]*>([\\s\\S]*?)</div>`))?.[1] || '', /11\/01/);
  }
});

test('Cost Total works through the real click handler and survives Refresh independently', async () => {
  const view = await dashboardPage('?period=last_7_days&endpoint=%2Fusage', html, dailyFixture);
  const speed = outputSpeedPanel(view.rendered);
  const tokenMetric = view.state.tokenUsageTrendMetric;
  view.requests.length = 0;
  view.clickCostTotal();
  view.clickNewChartDay('2026-11-01', 'cost');
  const cost = costPanel(view.rendered);
  assert.match(cost, /data-cost-total\s+aria-pressed="true"/);
  assert.match(cost, /data-cost-total-series/);
  assert.doesNotMatch(cost, /data-cost-model=/);
  assert.match(cost, /data-cost-values[^>]*>[\s\S]*11\/01[\s\S]*Total: 0\.000000001/);
  assert.equal(outputSpeedPanel(view.rendered), speed);
  assert.equal(view.state.tokenUsageTrendMetric, tokenMetric);
  assert.equal(view.requests.length, 0);
  await view.submit();
  assert.match(costPanel(view.rendered), /data-cost-total\s+aria-pressed="true"/);
  assert.match(costPanel(view.rendered), /data-cost-active-day="2026-11-01"/);
  view.clickModelMetric(null, 'cost');
  assert.match(costPanel(view.rendered), /data-cost-total-series/);
  assert.match(costPanel(view.rendered), /data-cost-model="model-alpha"/);
});

test('real Refresh dims previous chart data, then replaces it or hides it on failure', async () => {
  const view = await dashboardPage('?period=last_7_days&endpoint=%2Fusage', html, dailyFixture);
  const release = view.pauseDaily();
  await view.submit();
  assert.equal(view.state.isLoading, true);
  for (const panel of [outputSpeedPanel(view.rendered), costPanel(view.rendered)]) {
    assert.match(panel, /opacity-60/);
    assert.match(panel, /<svg/);
  }
  const changed = structuredClone(dailyFixture);
  changed.days[0].byModel[0].output_tokens_per_second = 9876.5;
  view.setDaily(changed);
  await release();
  assert.match(outputSpeedPanel(view.rendered), /model-alpha: 9876.5/);
  assert.doesNotMatch(outputSpeedPanel(view.rendered), /opacity-60/);
  const fail = view.pauseDaily();
  await view.submit();
  await fail('<daily failed>');
  for (const panel of [outputSpeedPanel(view.rendered), costPanel(view.rendered)]) {
    assert.match(panel, /&lt;daily failed&gt;/);
    assert.doesNotMatch(panel, /<svg|<daily failed>/);
  }
});

test('changing period, endpoint or credential clears prior chart data while requests are pending', async () => {
  for (const change of ['period', 'endpoint', 'credential']) {
    const view = await dashboardPage('?period=last_7_days&endpoint=%2Fusage', html, dailyFixture);
    const release = view.pauseDaily();
    if (change === 'period') await view.selectPeriod('lifetime');
    else {
      if (change === 'endpoint') view.setEndpoint('/usage?account=other');
      else view.setCredential('test-account-two');
      await view.submit();
    }
    assert.equal(view.state.isTokenUsageLoading, true);
    assert.equal(view.state.tokenUsageDailySummary, null);
    assert.doesNotMatch(view.rendered, /data-output-speed-chart|data-cost-chart/);
    if (change === 'period') {
      assert.match(outputSpeedPanel(view.rendered), /Loading\.\.\./);
      assert.match(costPanel(view.rendered), /Loading\.\.\./);
    }
    await release();
    assertTrendPanelOrder(view.rendered);
  }
});

test('refresh replaces speed and cost measurements and period changes switch chart granularity', async () => {
  const view = await dashboardPage('?period=-34day&endpoint=%2Fusage', html, dailyFixture);
  const initialPanel = outputSpeedPanel(view.rendered);
  const initialCost = costPanel(view.rendered);
  const changed = structuredClone(dailyFixture);
  changed.days[0].byModel[0].output_tokens_per_second = 9876.5;
  changed.days[0].byModel[0].costs[0] = { currency: 'USD', amount: 0.123456, total_cost_nanos: 123456000 };
  view.setDaily(changed);
  view.requests.length = 0;
  await view.submit();
  assertTokenUsageRequests(view.requests, '-34day');
  assertTrendPanelOrder(view.rendered);
  assert.notEqual(outputSpeedPanel(view.rendered), initialPanel);
  assert.notEqual(costPanel(view.rendered), initialCost);
  assert.match(outputSpeedPanel(view.rendered), /model-alpha: 9876.5/);
  assert.match(costPanel(view.rendered), /model-alpha: 0\.123456/);
  await view.selectPeriod('today');
  assert.match(view.rendered, /data-output-speed-chart/);
  assert.doesNotMatch(view.rendered, /data-cost-panel/);
  await view.selectPeriod('lifetime');
  assertTrendPanelOrder(view.rendered);
  assert.match(outputSpeedPanel(view.rendered), /model-alpha: 9876.5/);
  assert.match(costPanel(view.rendered), /model-alpha: 0\.123456/);
  await view.selectPeriod('-34day');
  assertTrendPanelOrder(view.rendered);
});

test('real page renders empty, single-day and null daily data without losing its other sections', async () => {
  for (const daily of [
    { ...dailyFixture, days: [], byModel: [] },
    { ...dailyFixture, days: [dailyFixture.days[0]] },
    { ...dailyFixture, days: [{ ...dailyFixture.days[1], byModel: [dailyFixture.days[1].byModel[0]] }] },
  ]) {
    const view = await dashboardPage('?period=-1day&endpoint=%2Fusage', html, daily);
    assert.equal((view.rendered.match(/data-output-speed-panel/g) || []).length, 1);
    assert.equal((view.rendered.match(/data-cost-panel/g) || []).length, 1);
    for (const heading of ['Model Breakdown', 'Session Breakdown', 'Request Events']) {
      assert.ok(view.rendered.includes(heading), `${heading} must still render`);
    }
    const panel = outputSpeedPanel(view.rendered);
    const cost = costPanel(view.rendered);
    if (!daily.days.length) {
      assert.match(panel, /No daily model data/);
      assert.match(cost, /No daily model data/);
    }
    else if (daily.days[0].byModel[0].output_tokens_per_second === null) {
      assert.match(panel, /model-alpha: —/);
      assert.doesNotMatch(panel, /<circle/);
      assert.match(cost, /model-alpha: —/);
      assert.doesNotMatch(cost, /<circle/);
    } else {
      assert.match(panel, /<circle/);
      assert.match(cost, /<circle/);
    }
  }
});

test('each model keeps the same color in speed and cost charts across re-renders', async () => {
  const view = await dashboardPage('?period=last_7_days&endpoint=%2Fusage', html, dailyFixture);
  const colors = (panel, chart) => new Map([...panel.matchAll(new RegExp(`<g data-${chart}-model="([^"]*)"><path[^>]*stroke="([^"]*)"`, 'g'))]
    .map(([, model, color]) => [model, color]));
  const speed = colors(outputSpeedPanel(view.rendered), 'output-speed');
  assert.equal(speed.size, 2);
  assert.deepEqual(colors(costPanel(view.rendered), 'cost'), speed);
  view.changeTrendModel('model-alpha');
  view.clickTrendMetric('output_tokens');
  assert.deepEqual(colors(outputSpeedPanel(view.rendered), 'output-speed'), speed);
  assert.deepEqual(colors(costPanel(view.rendered), 'cost'), speed);
  await view.selectPeriod('lifetime');
  assert.deepEqual(colors(costPanel(view.rendered), 'cost'), speed);
});

test('Today fetches hourly speeds from the selected endpoint with credentials and independent filters', async () => {
  const data = hourlySummary({ 0: { alpha: 7 }, 2: { alpha: 8, beta: 50 }, 12: { alpha: 9 } });
  const view = await dashboardPage('?period=today&endpoint=https%3A%2F%2Fexample.test%2Fprefix%2Fusage', html, dailyFixture, data);
  const hourlyRequests = () => view.requests.filter((url) => url.pathname.endsWith('/token-usage/hourly'));
  assert.equal(hourlyRequests().length, 1);
  assert.equal(hourlyRequests()[0].href, 'https://example.test/prefix/token-usage/hourly?period=today');
  const panel = outputSpeedPanel(view.rendered);
  assert.equal(tooltips(panel).length, 24);
  assert.equal(groups(panel)[0].dots.length, 3);
  assert.match(panel, />00:00<\/text>/);
  assert.match(panel, />23:00<\/text>/);
  assert.ok(view.rendered.indexOf('data-output-speed-panel') < view.rendered.indexOf('Model Breakdown'));
  assert.doesNotMatch(view.rendered, /Token Usage Over Time|data-cost-panel/);
  view.clickModelMetric('beta');
  assert.deepEqual(groups(outputSpeedPanel(view.rendered)).map(({ model }) => model), ['beta']);
  view.clickNewChartDay(String(data.hours[4].start_ms));
  assert.match(outputSpeedPanel(view.rendered), /data-output-speed-values[^>]*>[\s\S]*04:00[\s\S]*beta: —/);
  assert.equal(hourlyRequests().length, 1, 'Filtering and selecting hours must not fetch');
  view.setCredential('Bearer hourly-test-credential');
  await view.submit();
  const index = view.requests.findLastIndex((url) => url.pathname.endsWith('/token-usage/hourly'));
  assert.equal(view.requestHeaders[index].authorization, 'Bearer hourly-test-credential');
  assert.equal(hourlyRequests().length, 2);
  await view.selectPeriod('lifetime');
  assert.equal(hourlyRequests().length, 2, 'Non-Today periods must not fetch hourly data');
});

test('Today refresh retains the graph while loading, adds current-hour data and isolates hourly failures', async () => {
  const view = await dashboardPage('?period=today&endpoint=%2Fusage', html, dailyFixture,
    hourlySummary({ 2: { alpha: 10 } }));
  const release = view.pauseHourly();
  view.setHourly(hourlySummary({ 2: { alpha: 10 }, 12: { alpha: 20 } }));
  await view.submit();
  assert.match(outputSpeedPanel(view.rendered), /opacity-60/);
  assert.equal(groups(outputSpeedPanel(view.rendered))[0].dots.length, 1);
  await release();
  let panel = outputSpeedPanel(view.rendered);
  assert.doesNotMatch(panel, /opacity-60/);
  assert.equal(groups(panel)[0].dots.length, 2);
  assert.match(panel, /data-output-speed-values[^>]*>[\s\S]*12:00[\s\S]*alpha: 20/);
  assert.equal(tooltips(panel).length, 24);
  assert.ok(tooltips(panel).slice(13).every((title) => title.endsWith('alpha: —')));
  view.failHourly('<hourly unavailable>');
  await view.submit();
  panel = outputSpeedPanel(view.rendered);
  assert.match(panel, /Hourly model trend failed/);
  assert.match(panel, /&lt;hourly unavailable&gt;/);
  assert.doesNotMatch(panel, /<svg|<circle|<hourly unavailable>/);
  assert.equal(view.state.tokenUsageDailyError, null);
  assert.equal(view.state.tokenUsageSummaryError, null);
  for (const heading of ['Model Breakdown', 'Session Breakdown', 'Request Events']) assert.ok(view.rendered.includes(heading));
  view.setHourly(hourlySummary());
  await view.submit();
  panel = outputSpeedPanel(view.rendered);
  assert.match(panel, /data-output-speed-chart/);
  assert.equal(tooltips(panel).length, 24);
  assert.doesNotMatch(panel, /<circle|role="alert"/);
});

test('Today publishes native usage, sessions and events while the hourly chart is pending', async () => {
  const view = await dashboardPage('?period=today', html, dailyFixture, hourlySummary({ 12: { alpha: 11 } }), {
    summary: dailyFixture, sessions: ['sample-session'], fetchTitles: async () => Response.json({ 'sample-session': 'Example title' }),
  });
  const release = view.pauseHourly();
  await view.submit();
  assertTokenUsageRequests(view.requests, 'today');
  assert.equal(view.state.isTokenUsageLoading, false);
  assert.equal(view.state.isTokenUsageHourlyLoading, true);
  assert.match(view.rendered, /title="model-alpha">model-alpha<\/td>/);
  assert.equal((view.rendered.match(/title="sample-session">Example title<\/td>/g) ?? []).length, 2);
  assert.match(outputSpeedPanel(view.rendered), /Loading\.\.\./);
  const renders = view.fullRenders;
  const requests = view.requests.length;
  await release();
  assert.equal(view.fullRenders, renders);
  assert.equal(view.requests.length, requests);
  assert.equal(view.state.isTokenUsageHourlyLoading, false);
  assert.match(outputSpeedPanel(view.rendered), /alpha: 11/);
});

test('an early global hourly result waits for native isolation before display', async () => {
  let releaseNative;
  const options = { isolated: true, nativeGate: new Promise(resolve => { releaseNative = resolve; }) };
  const view = await dashboardPage('?period=today&endpoint=/usage', html, dailyFixture, hourlySummary({ 12: { global: 99 } }), options);
  assert.ok(view.requests.some(url => url.pathname === '/token-usage/hourly'));
  assert.equal(view.state.tokenUsageHourlySummary, null);
  assert.doesNotMatch(view.rendered, /global: 99/);
  releaseNative();
  await new Promise(setImmediate);
  assert.equal(view.state.isolateApiKeyUsage, true);
  assert.equal(view.state.tokenUsageHourlySummary, null);
  assert.match(outputSpeedPanel(view.rendered), /unavailable for isolated API keys/i);
});

test('Today speed data remains available when the independent daily request fails', async () => {
  const view = await dashboardPage('?period=today&endpoint=%2Fusage', html, dailyFixture,
    hourlySummary({ 12: { alpha: 11 } }));
  const release = view.pauseDaily();
  await view.submit();
  await release('daily unavailable');
  assert.equal(view.state.tokenUsageDailyError, 'daily unavailable');
  assert.match(outputSpeedPanel(view.rendered), /alpha: 11/);
  assert.doesNotMatch(outputSpeedPanel(view.rendered), /role="alert"/);
});

test('a different Today endpoint or credential clears previous hourly data before the response', async () => {
  for (const change of ['endpoint', 'credential']) {
    const view = await dashboardPage('?period=today&endpoint=%2Fusage', html, dailyFixture,
      hourlySummary({ 12: { old: 1 } }));
    const release = view.pauseHourly();
    view.setHourly(hourlySummary({ 12: { fresh: 2 } }));
    if (change === 'endpoint') view.setEndpoint('https://another.test/usage');
    else view.setCredential('different-credential');
    await view.submit();
    assert.equal(view.state.tokenUsageHourlySummary, null, change);
    assert.equal(view.state.isTokenUsageLoading, false, change);
    assert.equal(view.state.isTokenUsageHourlyLoading, true, change);
    assert.doesNotMatch(view.rendered, /data-output-speed-chart|old: 1/, change);
    await release();
    assert.match(outputSpeedPanel(view.rendered), /fresh: 2/, change);
  }
});

test('older hourly requests cannot restore stale data or errors after another refresh or connection change', async () => {
  for (const change of ['refresh', 'period', 'endpoint', 'credential', 'empty-endpoint']) {
    const view = await dashboardPage('?period=today&endpoint=%2Fusage', html, dailyFixture,
      hourlySummary({ 12: { old: 1 } }));
    if (change === 'credential') view.failHourly('stale credential error');
    const release = view.pauseHourly();
    await view.submit();
    view.setHourly(hourlySummary({ 12: { fresh: 2 } }));
    if (change === 'period') await view.selectPeriod('lifetime');
    else {
      if (change === 'endpoint') view.setEndpoint('https://another.test/usage');
      if (change === 'credential') view.setCredential('new-credential');
      if (change === 'empty-endpoint') view.setEndpoint('');
      await view.submit();
    }
    const currentPanel = outputSpeedPanel(view.rendered);
    const currentError = view.state.tokenUsageHourlyError;
    const currentSummary = view.state.tokenUsageHourlySummary;
    await release();
    assert.equal(view.state.tokenUsageHourlySummary, currentSummary, change);
    assert.equal(view.state.tokenUsageHourlyError, currentError, change);
    assert.equal(outputSpeedPanel(view.rendered), currentPanel, change);
    assert.equal(view.state.isTokenUsageLoading, false, change);
    assert.doesNotMatch(outputSpeedPanel(view.rendered), /old: 1|stale credential error/, change);
  }
});

const originalText = original.toString();
test('formatting changes in the upstream dashboard preserve initialization, refresh and pagination', async () => {
  const formatted = originalText
    .replace('function syncTokenUsageConnection() {', 'function syncTokenUsageConnection /* connection */ () {')
    .replace('        init();', '        const proxyUsage = null, totalTrendMetric = null;\n        init();')
    .replace('if (!isCurrentRequest()) return;\n\n            if (summaryResult', 'if (!isCurrentRequest()) return;\n\n\n            if (summaryResult')
    .replace('Promise.allSettled([', 'Promise /* scheduling */ . allSettled( [')
    .replace('Token usage fetch error:', 'Could not load token usage:')
    .replace('>Output speed</th>', ' data-hint="output > 0">Output\n speed</th>')
    .replace('fetchTokenUsageSessionsPage(page)', 'fetchTokenUsageSessionsPage( page )')
    .replace('</body>', '</BODY>').replaceAll('\n', '\r\n');
  const source = rewriteUsageViewer(Buffer.from(formatted), viewerConfig).toString();
  assert.ok(source.includes('data-hint="output > 0">Output\r\n speed</th>'));
  const view = await dashboardPage('?period=-1d&endpoint=/usage', source, dailyFixture);
  assert.equal(view.select.value, '-1day');
  assertTrendPanelOrder(view.rendered);
  await view.selectPeriod('today');
  assert.match(outputSpeedPanel(view.rendered), /data-output-speed-chart/);
  await view.viewer.fetchTokenUsageEventsPage(2);
  assert.equal(view.requests.at(-1).searchParams.get('page'), '2');
});

test('missing or ambiguous integration points fail before serving the page', () => {
  for (const [label, source] of [
    ['period select', originalText.replace('id="token-usage-period"', 'id="renamed"')],
    ['period select binding', originalText.replace('          "token-usage-period"', '          "renamed"')],
    ['initializer for DEFAULT_ENDPOINT', originalText.replace('const DEFAULT_ENDPOINT = "http://localhost:4141/usage";', 'let DEFAULT_ENDPOINT;')],
    ['renderTokenUsageDailyTrend', originalText.replace('function renderTokenUsageDailyTrend(', 'function changedTrend(')],
    ['daily trend slot', originalText.replace('${renderTokenUsageDailyTrend(', '${changedTrend(')],
    ['init call', originalText.replace('        init();', '        init(); init();')],
    ['usage request batch', originalText.replace('await Promise.allSettled([\n                fetchJson(buildTokenUsageSummaryUrl', 'await Promise.all([\n                fetchJson(buildTokenUsageSummaryUrl')],
  ]) {
    assert.throws(() => rewriteUsageViewer(Buffer.from(source), viewerConfig), error =>
      error instanceof UsageViewerError && error.status === 502 && error.message.includes(label), label);
  }
  // Text outside the dashboard script is never a second integration point.
  const text = '<p>function renderTokenUsageDailyTrend(dailySummary, error) {</p>';
  assert.ok(rewriteUsageViewer(Buffer.from(originalText + text), viewerConfig).toString().endsWith(text));
});

test('rewriting preserves arbitrary source bytes outside its ASCII edits', () => {
  const sentinel = Buffer.from([0x00, 0x80, 0xff, 0xe9, 0xc0]);
  const prefix = Buffer.from([0xff, 0x80]);
  const suffix = Buffer.from([0xfe, 0x81]);
  const placeholder = Buffer.from('SOURCE_BYTE_SENTINEL');
  const control = Buffer.from(originalText.replace('Copilot API Dashboard', placeholder.toString()));
  const originalIndex = control.indexOf(placeholder);
  const source = Buffer.concat([prefix, control.subarray(0, originalIndex), sentinel,
    control.subarray(originalIndex + placeholder.length), suffix]);
  const saved = Buffer.from(source);
  const rewrittenControl = rewriteUsageViewer(control, viewerConfig);
  const rewrittenIndex = rewrittenControl.indexOf(placeholder);
  const expected = Buffer.concat([prefix, rewrittenControl.subarray(0, rewrittenIndex), sentinel,
    rewrittenControl.subarray(rewrittenIndex + placeholder.length), suffix]);
  assert.deepEqual(rewriteUsageViewer(source, viewerConfig), expected);
  assert.deepEqual(source, saved);
});
