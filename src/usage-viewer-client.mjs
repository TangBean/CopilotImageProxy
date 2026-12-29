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
const sameScope = (a, b) => sameAccess(a, b) && a.filters === b.filters;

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
  return { url, override, kind, period, filters: filters.toString(), headers };
}

function sessionTitles(document) {
  const titles = new Map();

  function restoreCell(cell, { id, title }) {
    if (!cell.childElementCount && cell.title === id && cell.textContent === title) cell.textContent = id;
    titles.delete(cell);
  }

  function restoreTitles() {
    for (const [cell, item] of titles) restoreCell(cell, item);
  }

  function showTitles(state) {
    for (const [cell, item] of titles) {
      if (!cell.isConnected || cell.title !== item.id || cell.textContent !== item.title) restoreCell(cell, item);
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

  return { restore: restoreTitles, show: showTitles };
}

function createPanels(document, createTrendChart, hourly) {
  const colors = new Map();
  const host = document.createElement('div');
  host.dataset.cipTrends = '';
  const speed = createTrendChart(document, 'output-speed', colors);
  const cost = hourly ? null : createTrendChart(document, 'cost', colors);
  host.append(speed.panel);
  if (cost) host.append(cost.panel);
  let rendered;
  let language;
  return {
    host,
    show(plot, anchor) {
      if (host.nextSibling !== anchor) anchor.before(host);
      if (rendered === plot && language === document.documentElement.lang) return;
      speed.update({ ...plot, hourly });
      cost?.update(plot);
      rendered = plot;
      language = document.documentElement.lang;
    },
    dispose() {
      speed.dispose();
      cost?.dispose();
      host.remove();
    },
  };
}

function isIsolated(response) {
  const isolation = response.headers.get('x-api-key-usage-isolated');
  return isolation !== null && isolation !== 'false';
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
  let todaySummary;
  let createTrendChart;
  let charts = null;
  let queued = false;
  const titles = sessionTitles(document);

  function updatePeriod(value) {
    if (current && current.period !== value) clear();
    selection = value;
    const url = new URL(location.href);
    if (url.searchParams.get('period') === value) return;
    url.searchParams.set('period', value);
    history.replaceState(history.state, '', url);
  }

  function syncPicker(next) {
    const mounted = !picker && next;
    if (picker && !next) clear();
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
      // React can remount a populated panel without fetching again. Use the
      // native control to recover the current filters on that mount.
      const catchUp = !current && breakdown(document, picker);
      initializing = false;
      if (change) picker.value = selection;
      if (change || catchUp) picker.dispatchEvent(new window.Event('change', { bubbles: true }));
      bootstrap = null;
    }
  }

  function clear() {
    current?.controller.abort();
    current = null;
    titles.restore();
    charts?.dispose();
    charts = null;
  }

  function isolate(state) {
    if (state.isolated) return;
    state.isolated = true;
    state.controller.abort();
    state.titles = null;
    titles.restore();
    state.plot = { error: state.period === 'today' ? 'isolated' : 'failed' };
    schedule();
  }

  async function loadLocal(state, path, apply) {
    const { signal } = state.controller;
    let data = null;
    try {
      const response = await nativeFetch(location.origin + prefix + path, {
        headers: state.headers, cache: 'no-store', mode: 'same-origin', redirect: 'error', signal,
      });
      if (signal.aborted) return;
      if (isIsolated(response)) return isolate(state);
      if (response.ok) data = await response.json();
    } catch { /* The panel or title fallback handles a missing result. */ }
    if (signal.aborted) return;
    apply(data);
    schedule();
  }

  function loadExtras(state) {
    if (!state.authorized || state.controller.signal.aborted) return;
    if (charts && state.period === 'today' && !state.started.has('hourly')) {
      state.started.add('hourly');
      void loadLocal(state, '/token-usage/hourly?' + state.filters, summary => {
        state.plot = Array.isArray(summary?.hours) ? { summary } : { error: 'failed' };
      });
    }
    if (state.ids.size && !state.started.has('titles')) {
      state.started.add('titles');
      void loadLocal(state, '/__session-titles', names => { state.titles = names; });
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
      try {
        charts ??= createPanels(document, createTrendChart, current.period === 'today');
        charts.show(current.plot, anchor);
      } catch {
        current.failedPlot = current.plot;
        charts?.dispose();
        charts = null;
      }
    } else charts?.host.remove();
    loadExtras(current);
    titles.show(current);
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
    const { filters, period, headers, kind } = request;
    const primary = period === 'today' ? 'summary' : 'daily';
    const same = sameScope(current, request);
    // An older daily request can fail after a switch and trigger its own
    // summary fallback. Only the primary request starts a new refresh.
    if (kind !== primary) return same ? current : null;
    let previous;
    if (same) {
      if (current.failedPlot !== current.plot) previous = current.plot.summary;
      current.controller.abort();
      titles.restore();
    } else clear();
    current = {
      filters, period, headers, primary, controller: new AbortController(),
      plot: { loading: true, summary: previous }, ids: new Set(), started: new Set(),
    };
    schedule();
    return current;
  }

  // Observe a clone. Only a successful summary or daily response enables local reads.
  async function observe(request, pending) {
    const state = begin(request);
    if (!state) return;
    const { kind } = request;
    try {
      const response = await pending;
      if (state !== current) return;
      if (response.status === 401 || response.status === 403) return clear();
      const isolated = isIsolated(response);
      if (isolated) isolate(state);
      if (!response.ok) throw new Error();
      const data = await response.clone().json();
      if (state !== current || state.isolated && !isolated) return;
      if (data.period !== (state.period.startsWith('-') ? 'custom' : state.period)) throw new Error();
      if (kind === 'events' || kind === 'sessions') {
        for (const row of data.items) if (row.session_id) state.ids.add(row.session_id);
        return;
      }
      if (typeof data.range?.display_label === 'string') state.displayLabel = data.range.display_label;
      state.authorized = true;
      if (state.period !== 'today' && kind === 'daily') {
        state.plot = Array.isArray(data.days) ? { summary: data } : { error: 'failed' };
      }
    } catch {
      if (kind === state.primary && !state.isolated) state.plot = { error: 'failed' };
    } finally {
      if (state === current) schedule();
    }
  }

  function track(request, pending) {
    // A failed relative day can fall back to a lone Today summary with old
    // filters. A native Today refresh issues its summary and pages together.
    if (request.kind === 'summary' && request.period === 'today') {
      const summary = { request, pending };
      todaySummary = summary;
      window.queueMicrotask(() => { if (todaySummary === summary) todaySummary = null; });
      return;
    }
    const page = request.kind === 'events' || request.kind === 'sessions';
    if (page && todaySummary && sameScope(todaySummary.request, request)) {
      void observe(todaySummary.request, todaySummary.pending).catch(() => {});
      todaySummary = null;
    }
    void observe(request, pending).catch(() => {});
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
    if (request && request.kind !== 'traces') track(request, pending);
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
