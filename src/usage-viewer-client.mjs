function periodPicker(document) {
  const choices = Array.from(document.querySelectorAll('select')).filter(select => {
    const values = new Set(Array.from(select.options, option => option.value));
    return values.has('today') && ['last_7_days', 'last_30_days', 'this_week', 'lifetime'].some(value => values.has(value));
  });
  return choices.length === 1 ? choices[0] : null;
}

function breakdown(document, picker) {
  const section = document.getElementById('token-usage-breakdown');
  if (section) return section;
  // A renamed section still groups the model/session tabs and their table.
  for (let parent = picker.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
    const tabs = parent.querySelector('[role="tablist"]');
    if (!tabs || !parent.querySelector('[role="tabpanel"]')) continue;
    let child = tabs;
    while (child.parentElement !== parent) child = child.parentElement;
    if (!child.contains(picker)) return child;
  }
  return null;
}

const accessHeaders = ['authorization', 'x-api-key', 'x-goog-api-key'];
const sameAccess = (a, b) => a && accessHeaders.every(name => a.headers.get(name) === b.headers.get(name));

function usageRequest(window, input, init, prefix, relative) {
  const method = init?.method ?? input?.method ?? 'GET';
  if (method.toUpperCase() !== 'GET') return null;
  const url = new URL(input?.url ?? input, window.location.href);
  if (url.origin !== window.location.origin) return null;
  const match = /^(\/admin)?\/token-usage(?:\/(daily|events|sessions|traces))?$/.exec(url.pathname);
  if (!match || (match[1] ?? '') !== prefix) return null;
  const kind = match[2] ?? 'summary';
  const params = url.searchParams;
  // The native request builder normalizes unknown picker values to today.
  const override = relative && params.get('period') === 'today';
  if (override) params.set('period', relative);
  const period = params.get('period');
  if (!period) return null;
  const filters = new URLSearchParams(params);
  filters.delete('page');
  filters.delete('page_size');
  filters.sort();
  const original = new Headers(init?.headers ?? input?.headers);
  const headers = new Headers();
  for (const name of accessHeaders) {
    if (original.has(name)) headers.set(name, original.get(name));
  }
  return { url, override, kind, prefix, period, filters: filters.toString(), headers };
}

export function installUsageViewer(window, requestedPeriod) {
  const { document, location, history } = window;
  const nativeFetch = window.fetch.bind(window);
  const readOnly = /^\/console\/usage\/?$/.test(location.pathname);
  const prefix = readOnly ? '' : '/admin';
  const initial = requestedPeriod ?? new URL(location.href).searchParams.get('period');
  const match = /^-([1-9]\d*)[ _]?d(?:ay)?$/i.exec(initial);
  const relative = match ? `-${match[1]}day` : null;
  const nativePeriod = initial === 'week' ? 'last_7_days' : initial === 'month' ? 'last_30_days' : initial;
  let selection = relative ?? (readOnly ? null : nativePeriod);
  let picker = null;
  let initializing = true;
  let bootstrap = null;
  let current = null;
  let createTrendChart;
  let charts = null;
  let queued = false;
  const titles = new Map();

  function updatePeriod(value) {
    selection = value;
    const url = new URL(location.href);
    if (url.searchParams.get('period') === value) return;
    url.searchParams.set('period', value);
    history.replaceState(history.state, '', url);
  }

  function syncPicker(next) {
    const mounted = !picker && next;
    picker = next;
    if (!picker) {
      bootstrap = null;
      return;
    }
    if (relative) {
      let option = Array.from(picker.options).find(item => item.value === relative);
      if (!option) {
        option = document.createElement('option');
        option.value = relative;
        picker.append(option);
      }
      const label = (current?.period === relative && current.displayLabel) || relative.replace('day', ' Day');
      if (option.textContent !== label) option.textContent = label;
    }
    if (mounted) {
      const change = selection && picker.value !== selection &&
        Array.from(picker.options).some(option => option.value === selection);
      // When the async module arrived after first paint, use the native
      // control once to catch up with the already rendered query.
      const catchUp = initializing && !current && breakdown(document, picker);
      initializing = false;
      if (change) picker.value = selection;
      if (change || catchUp) picker.dispatchEvent(new window.Event('change', { bubbles: true }));
      bootstrap = null;
    }
  }

  function restoreTitles() {
    for (const [cell, { id, title }] of titles) {
      if (cell.isConnected && !cell.childElementCount && cell.title === id && cell.textContent === title) cell.textContent = id;
    }
    titles.clear();
  }

  function showTitles(state) {
    for (const [cell, item] of titles) {
      if (!cell.isConnected || cell.title !== item.id) titles.delete(cell);
    }
    if (!state.titles) return;
    for (const cell of document.querySelectorAll('td[title]')) {
      const id = cell.title;
      if (!state.ids.has(id) || cell.childElementCount || cell.textContent !== id) continue;
      const heading = cell.closest('table')?.querySelector('thead tr')?.children[cell.cellIndex]?.textContent.trim();
      const session = cell.dataset.field ? cell.dataset.field === 'session_id' :
        heading ? /^(session|会话)(\s*id)?$/i.test(heading) : cell.classList.contains('font-mono');
      if (!session) continue;
      const title = Object.hasOwn(state.titles, id) && state.titles[id];
      if (typeof title !== 'string' || !title.trim() || title === id) continue;
      titles.set(cell, { id, title });
      cell.textContent = title;
    }
  }

  function removeCharts() {
    if (charts) {
      charts.speed.dispose();
      charts.cost.dispose();
      charts.host.remove();
      charts = null;
    }
  }

  function clear() {
    current?.controller.abort();
    current = null;
    restoreTitles();
    removeCharts();
  }

  function showCharts(state, anchor) {
    if (!charts) {
      const colors = new Map();
      const host = document.createElement('div');
      host.dataset.cipTrends = '';
      const speed = createTrendChart(document, 'output-speed', colors);
      const cost = createTrendChart(document, 'cost', colors);
      charts = { host, speed, cost };
      host.append(speed.panel, cost.panel);
    }
    const { host, speed, cost } = charts;
    if (host.nextSibling !== anchor) anchor.before(host);
    const language = document.documentElement.lang;
    if (charts.rendered === state.plot && charts.language === language) return;
    charts.rendered = state.plot;
    charts.language = language;
    const hourly = state.period === 'today';
    speed.update({ ...state.plot, hourly });
    if (hourly) cost.panel.remove();
    else {
      if (!cost.panel.isConnected) host.append(cost.panel);
      cost.update(state.plot);
    }
  }

  async function loadLocal(state, path) {
    const response = await nativeFetch(location.origin + state.prefix + path, {
      headers: state.headers, cache: 'no-store', mode: 'same-origin', redirect: 'error', signal: state.controller.signal,
    });
    if (!response.ok || response.headers.get('x-api-key-usage-isolated') === 'true') return null;
    return response.json();
  }

  function loadExtras(state) {
    if (!state.authorized || state.pending || state.isolated || state.controller.signal.aborted) return;
    if (createTrendChart && charts && state.period === 'today' && !state.hourlyStarted) {
      state.hourlyStarted = true;
      loadLocal(state, '/token-usage/hourly?' + state.filters).catch(() => null).then(summary => {
        if (state !== current || state.isolated) return;
        state.plot = Array.isArray(summary?.hours) ? { summary } : { error: 'failed' };
        schedule();
      });
    }
    if (state.ids.size && !state.titlesStarted) {
      state.titlesStarted = true;
      loadLocal(state, '/__session-titles').catch(() => null).then(names => {
        if (state !== current || state.isolated) return;
        state.titles = names;
        schedule();
      });
    }
  }

  function sync() {
    syncPicker(periodPicker(document));
    if (!picker || !current || picker.value !== current.period) {
      charts?.host.remove();
      if (!picker && document.querySelector('input[type="password"]')) clear();
      return;
    }
    const anchor = breakdown(document, picker);
    if (anchor && createTrendChart && current.failedPlot !== current.plot) {
      try { showCharts(current, anchor); }
      catch {
        current.failedPlot = current.plot;
        removeCharts();
      }
    } else charts?.host.remove();
    loadExtras(current);
    showTitles(current);
  }

  function schedule() {
    if (queued) return;
    queued = true;
    window.queueMicrotask(() => {
      queued = false;
      try { sync(); }
      catch { clear(); }
    });
  }

  function begin(request) {
    const { prefix, filters, period, headers, kind } = request;
    const primary = kind === 'summary' || kind === 'daily';
    const same = sameAccess(current, request) && current.filters === filters;
    if (!same || (primary && current.started.has(kind))) {
      const previous = same && current.failedPlot !== current.plot ? current.plot.summary : null;
      if (!same) clear();
      else {
        current.controller.abort();
        restoreTitles();
      }
      current = {
        prefix, filters, period, headers, controller: new AbortController(),
        plot: { loading: true, summary: previous }, ids: new Set(), started: new Set(), pending: 0,
      };
    }
    current.started.add(kind);
    current.pending++;
    schedule();
    return current;
  }

  // The native caller can consume its response before local queries finish.
  async function observe(request, pending) {
    const state = begin(request);
    const { kind } = request;
    try {
      const response = await pending;
      if (state !== current) return;
      const isolation = response.headers.get('x-api-key-usage-isolated');
      const isolated = isolation !== null && isolation !== 'false';
      if (isolated && !state.isolated) {
        state.isolated = true;
        state.titles = null;
        state.controller.abort();
        restoreTitles();
        state.plot = state.period === 'today' ? { error: 'isolated' } : { loading: true };
      }
      if (response.status === 401 || response.status === 403) {
        clear();
        return;
      }
      if (!response.ok) throw new Error();
      const data = await response.clone().json();
      if (state !== current || (state.isolated && !isolated)) return;
      if (data.period !== (state.period.startsWith('-') ? 'custom' : state.period)) throw new Error();
      if (kind === 'events' || kind === 'sessions') {
        for (const row of data.items) if (row.session_id) state.ids.add(row.session_id);
        return;
      }
      if (typeof data.range?.display_label === 'string') state.displayLabel = data.range.display_label;
      state.authorized = true;
      if (state.period !== 'today' && (kind === 'daily' || !state.started.has('daily'))) {
        state.plot = Array.isArray(data.days) ? { summary: data } : { error: 'failed' };
      }
    } catch {
      if ((kind === 'daily' && state.period !== 'today') || (kind === 'summary' && state.period === 'today')) {
        state.plot = { error: 'failed' };
      }
    } finally {
      state.pending--;
      if (!state.pending && state.isolated && state.plot.loading) state.plot = { error: 'failed' };
      if (state === current) schedule();
    }
  }

  window.fetch = (input, init) => {
    let request;
    let share;
    try {
      if (relative && readOnly && initializing && !bootstrap && periodPicker(document)) bootstrap = new Map();
      const active = selection === relative && (picker?.isConnected || bootstrap);
      request = usageRequest(window, input, init, prefix, active ? relative : null);
      if (request?.override) {
        // The Console starts Today before the relative option mounts. A daily
        // result includes the summary, so both initial renders can share it.
        share = bootstrap && request.kind !== 'traces' && typeof input === 'string' && !init?.signal;
        if (share && request.kind === 'summary') {
          request.kind = 'daily';
          request.url.pathname += '/daily';
        }
        const existing = share && bootstrap.get(request.url.href);
        if (sameAccess(existing, request)) return existing.pending.then(response => response.clone());
        input = input instanceof window.Request ? new window.Request(request.url, input) : request.url.href;
      }
    } catch { return nativeFetch(input, init); }
    const pending = nativeFetch(input, init);
    if (request && request.kind !== 'traces') void observe(request, pending).catch(() => {});
    if (share) {
      bootstrap.set(request.url.href, { headers: request.headers, pending });
      return pending.then(response => response.clone());
    }
    return pending;
  };
  document.addEventListener('change', event => {
    if (event.target === picker) updatePeriod(picker.value);
  }, true);
  const observer = new window.MutationObserver(records => {
    if (records.some(record => !charts?.host.contains(record.target))) schedule();
  });
  observer.observe(document.documentElement, {
    subtree: true, childList: true, attributes: true, attributeFilter: ['lang', 'title'],
  });
  schedule();
  return import('./usage-trends.mjs').then(module => {
    createTrendChart = module.createTrendChart;
    schedule();
  }, () => { /* The picker and session titles work without the optional charts. */ });
}

if (typeof window !== 'undefined') installUsageViewer(window, new URL(import.meta.url).searchParams.get('period'));
