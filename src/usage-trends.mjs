// Injected into the upstream dashboard's scope by usage-viewer.mjs.
function formatModelTrendValue(value) {
  return value === null ? '\u2014' : value.toLocaleString('en-US', {
    maximumSignificantDigits: 6, useGrouping: false,
  });
}

function modelTrendColor(model) {
  const palette = ['blue', 'green', 'aqua', 'yellow', 'purple', 'orange', 'red', 'gray'];
  let hash = 2166136261;
  for (const char of model) hash = Math.imul(hash ^ char.codePointAt(0), 16777619) >>> 0;
  return `var(--color-${palette[hash % palette.length]}-accent)`;
}

function handleModelDailyTrendClick(event) {
  if (!(event.target instanceof Element)) return;
  for (const key of Object.keys(modelDailyTrendState)) {
    const selection = modelDailyTrendState[key];
    const all = event.target.closest(`[data-${key}-all]`);
    const total = event.target.closest(`[data-${key}-total]`);
    const metric = event.target.closest(`[data-${key}-metric]`);
    const day = event.target.closest(`[data-${key}-day]`);
    if (all) selection.metric = null;
    else if (total) selection.metric = totalTrendMetric;
    else if (metric) selection.metric = metric.getAttribute(`data-${key}-metric`);
    else if (day) selection.day = day.getAttribute(`data-${key}-day`);
    else continue;
    render();
    return;
  }
}

function renderModelDailyTrend(dailySummary, error, { key, title, valueOf, includeTotal = false, hourly = false }) {
  if (state.tokenUsagePeriod === 'today' && !hourly) return '';
  const loading = hourly ? state.isTokenUsageHourlyLoading : state.isTokenUsageLoading;
  const days = hourly
    ? (dailySummary?.hours || []).map((hour) => ({ ...hour, date: String(hour.start_ms) }))
    : dailySummary?.days || [];
  const formatBucket = hourly ? (day) => day.hour : (day) => formatChartDate(day.date);
  const rows = days.map((day) => new Map((day.byModel || []).map((row) => [row.model, row])));
  const models = [...new Set([
    ...(dailySummary?.byModel || []).map((row) => row.model),
    ...rows.flatMap((day) => [...day.keys()]),
  ])].filter((model) => typeof model === 'string').sort();
  const readValue = (row) => {
    const value = valueOf(row);
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  };
  const series = models.map((model) => ({
    id: model, label: model, color: modelTrendColor(model), values: rows.map((day) => readValue(day.get(model))),
  }));
  if (includeTotal) series.unshift({
    id: totalTrendMetric, label: 'Total', color: 'var(--color-fg-lightest)',
    values: days.map((day) => readValue(day.totals)),
  });
  const empty = !hourly && !models.length && !series.some(({ values }) => values.some(value => value !== null));
  return renderTrendPanel({ key, title, days, series, range: dailySummary?.range, formatBucket,
    loading, error, hourly, empty, ready: Boolean(dailySummary) });
}

function renderTrendPanel({ key, title, days, series, range, formatBucket, loading, error, hourly, empty, ready, notice }) {
  const selection = modelDailyTrendState[key];
  if (ready && !error) {
    if (!series.some(({ id }) => id === selection.metric)) selection.metric = null;
    if (!days.some((day) => day.date === selection.day)) selection.day = null;
  }
  const visible = selection.metric === null ? series : series.filter(({ id }) => id === selection.metric);
  const buttons = [{ id: null, label: 'All', color: 'var(--color-fg-lightest)' }, ...series].map(({ id, label, color }) => {
    const active = selection.metric === id;
    const attribute = id === null ? `data-${key}-all` : id === totalTrendMetric ? `data-${key}-total` : `data-${key}-metric="${escapeHtml(id)}"`;
    return `<button type="button" ${attribute}
      aria-pressed="${active}" class="pill-button inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold max-w-full text-left"
      style="background-color: ${active ? 'rgba(37, 99, 235, 0.1)' : 'var(--color-bg)'}; border-color: ${active ? 'rgba(37, 99, 235, 0.28)' : 'var(--color-bg-light-2)'}; color: ${active ? 'var(--color-blue)' : 'var(--color-fg-medium)'};">
      <span class="h-2 w-2 rounded-full shrink-0" style="background-color: ${color};"></span>
      <span style="overflow-wrap:anywhere;min-width:0">${escapeHtml(label)}</span>
    </button>`;
  }).join('');

  let body;
  const errorTitle = key === 'credits' ? 'GitHub account unavailable' : hourly ? 'Hourly model trend failed' : 'Daily model trend failed';
  if (error) body = `<div class="p-4">${renderError(error, errorTitle)}</div>`;
  else if (loading && !ready) {
    body = '<div class="p-4 min-h-[14rem] text-sm animate-pulse" style="color: var(--color-gray);">Loading...</div>';
  } else if (!days.length || empty) {
    body = renderEmptyState(`No ${hourly ? 'hourly' : 'daily'} model data for the selected period.`);
  } else {
    body = renderModelDailyTrendChart(days, series, visible, selection.day, key, formatBucket, loading);
  }
  return `<section data-${key}-panel class="mt-3 grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_304px] gap-3">
    <div class="panel min-w-0">
      <div class="panel-header"><div>
        <p id="${key}-title" class="panel-title">${title}</p>
        <p class="panel-meta">${escapeHtml(renderTokenUsageRangeText(state.tokenUsagePeriod, range || null))}</p>
        ${notice ? `<p class="panel-meta">${escapeHtml(notice)}</p>` : ''}
      </div></div>
      ${body}
    </div>
    <aside class="panel min-w-0">
      <div class="panel-header"><div><p class="panel-title">Filters</p><p class="panel-meta">Applied to the trend chart</p></div></div>
      <div class="p-4 space-y-4"><div><div class="field-label">Metric</div>
        <div class="flex flex-wrap gap-2">${buttons}</div>
      </div></div>
    </aside>
  </section>`;
}

function renderModelDailyTrendChart(days, series, visible, selectedDay, key, formatBucket, loading) {
  const width = 720, height = 220;
  const padding = { bottom: 34, left: 58, right: 16, top: 16 };
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;
  let maximum = 0;
  let latestIndex = days.length - 1;
  for (let index = 0; index < days.length; index += 1) {
    for (const { values } of visible) {
      if (values[index] === null) continue;
      maximum = Math.max(maximum, values[index]);
      latestIndex = index;
    }
  }
  const selectedIndex = days.findIndex((day) => day.date === selectedDay);
  const activeIndex = selectedIndex >= 0 ? selectedIndex : latestIndex;
  const activeDay = days[activeIndex];
  const ceiling = maximum || 1;
  const x = (index) => days.length === 1 ? padding.left + plotWidth / 2 : padding.left + index / (days.length - 1) * plotWidth;
  const y = (value) => padding.top + plotHeight - Math.max(0, value) / ceiling * plotHeight;
  const grid = Array.from({ length: 5 }, (_, index) => {
    const value = ceiling * (index / 4);
    const formatted = formatModelTrendValue(value);
    const label = formatted.length > 7 ? value.toExponential(2) : formatted;
    return `<line x1="${padding.left}" x2="${width - padding.right}" y1="${y(value)}" y2="${y(value)}" stroke="var(--color-bg-light-2)" stroke-width="1" />
      <text x="${padding.left - 8}" y="${y(value) + 4}" text-anchor="end" font-size="11" fill="var(--color-gray-accent)">${label}</text>`;
  }).join('');
  const labelEvery = Math.max(1, Math.ceil(days.length / 6));
  const labels = days.map((day, index) => index % labelEvery && index !== days.length - 1 ? '' :
    `<text x="${x(index)}" y="${height - 10}" text-anchor="middle" font-size="11" fill="var(--color-gray-accent)">${escapeHtml(formatBucket(day))}</text>`).join('');
  const lines = visible.map(({ id, color, values }) => {
    let connected = false;
    const path = values.map((value, index) => {
      if (value === null) { connected = false; return ''; }
      const command = connected ? 'L' : 'M';
      connected = true;
      return `${command}${x(index)},${y(value)}`;
    }).join(' ');
    const dots = values.map((value, index) => value === null ? '' :
      `<circle cx="${x(index)}" cy="${y(value)}" r="2.5" fill="${color}" />`).join('');
    const attribute = id === totalTrendMetric ? `data-${key}-total-series` : `data-${key}-model="${escapeHtml(id)}"`;
    return `<g ${attribute}><path d="${path}" fill="none" stroke="${color}" stroke-linecap="round" stroke-linejoin="round" stroke-width="2.25" />${dots}</g>`;
  }).join('');
  const marker = `<line data-${key}-active-day="${escapeHtml(activeDay.date)}" x1="${x(activeIndex)}" x2="${x(activeIndex)}"
    y1="${padding.top}" y2="${padding.top + plotHeight}" stroke="var(--color-bg-light-4)" stroke-dasharray="4 4" stroke-width="1" />`;
  function valuesFor(index) {
    const format = key === 'credits' ? formatCreditValue : formatModelTrendValue;
    const values = visible.map(line => {
      const note = line.notes?.[index];
      return `${line.label}: ${format(line.values[index])}${note ? ' (' + note + ')' : ''}`;
    });
    if (key === 'credits' && visible.length === 2) values.push(...days[index].details);
    return values;
  }
  const hitWidth = days.length === 1 ? plotWidth : plotWidth / (days.length - 1);
  const hover = days.map((day, index) => {
    const start = Math.max(padding.left, x(index) - hitWidth / 2);
    const end = Math.min(width - padding.right, x(index) + hitWidth / 2);
    const tooltip = [formatBucket(day), ...valuesFor(index)].join('\n');
    return `<rect data-${key}-day="${escapeHtml(day.date)}" x="${start}" y="${padding.top}" width="${end - start}" height="${plotHeight}" fill="transparent" style="cursor: pointer;"><title>${escapeHtml(tooltip)}</title></rect>`;
  }).join('');
  const legend = series.map(({ label, color }) => `<span class="inline-flex items-center gap-1.5 text-xs font-medium max-w-full" style="color: var(--color-gray);">
    <span class="h-2 w-2 rounded-full shrink-0" style="background-color: ${color};"></span>
    <span style="overflow-wrap:anywhere;min-width:0">${escapeHtml(label)}</span></span>`).join('');
  const activeValues = valuesFor(activeIndex).map(value =>
    `<span style="overflow-wrap:anywhere;min-width:0">${escapeHtml(value)}</span>`).join('');
  return `<div class="p-4 ${loading ? 'opacity-60' : ''}">
    <svg data-${key}-chart class="w-full h-56" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="${key}-title">
      ${grid}${labels}${marker}${lines}${hover}
    </svg>
    <div data-${key}-legend class="mt-2 flex flex-wrap gap-5">${legend}</div>
    <div data-${key}-values class="mt-2 flex flex-wrap gap-3 px-3 py-2 text-xs" style="background-color: var(--color-bg-soft); color: var(--color-fg-dark);">
      <span class="font-semibold" style="color: var(--color-fg-lightest);">${escapeHtml(formatBucket(activeDay))}</span>${activeValues}
    </div>
  </div>`;
}

function renderOutputSpeedTrend(dailySummary, error) {
  return renderModelDailyTrend(dailySummary, error, {
    key: 'output-speed', title: 'Output speed (tokens/s)',
    hourly: state.tokenUsagePeriod === 'today',
    valueOf: (row) => row?.output_tokens_per_second,
  });
}

function renderCostTrend(dailySummary, error) {
  return renderModelDailyTrend(dailySummary, error, {
    key: 'cost', title: 'Cost (USD)', includeTotal: true,
    valueOf: (row) => getCostAmount(row?.costs?.find((cost) => cost.currency === 'USD')),
  });
}

function formatCreditValue(value) {
  if (value === null) return '\u2014';
  return value.toLocaleString('en-US', { maximumFractionDigits: Math.abs(value) < 0.01 ? 7 : 2 });
}

function creditDay(row) {
  const usd = value => (value / 100).toLocaleString('en-US', {
    style: 'currency', currency: 'USD', maximumFractionDigits: Math.abs(value) < 0.01 ? 9 : 4,
  });
  const credits = Number.isFinite(row?.credits) ? row.credits : null;
  const cost = Number.isFinite(row?.cost_nanos) ? row.cost_nanos / 1e7 : null;
  let coverage = '';
  if (row?.discontinuity) coverage = 'counter changed';
  else if (credits === null) coverage = row?.from ? 'first sample ' + row.from : 'no samples';
  else if (row.partial) coverage = 'partial ' + row.from + '\u2013' + row.to;
  if (row?.reset_gap) coverage += ', reset gap excluded';
  const priced = cost !== null && credits !== null;
  const gap = priced ? Math.round((cost - credits) * 1e7) / 1e7 : null;
  const details = [];
  if (priced) {
    details.push('Gap (USD \u00d7 100 \u2212 GitHub): ' + (gap > 0 ? '+' : '') + formatCreditValue(gap));
    if (row.cancelled_nanos > 0) details.push('Cancelled (included): ' + formatCreditValue(row.cancelled_nanos / 1e7));
  }
  return {
    credits, cost, details,
    accountNote: [coverage, credits === null ? '' : usd(credits)].filter(Boolean).join(', '),
    costNote: cost === null ? '' : usd(cost) +
      (credits === null ? ', full day' : row.partial ? ', same interval' : ''),
  };
}

function periodCreditRows(daily) {
  const byDate = new Map((state.tokenUsageCredits?.days || []).map(day => [day.date, day]));
  const dates = new Set((daily?.days || []).map(day => day.date));
  for (const date of byDate.keys()) dates.add(date);
  return [...dates].sort().map(date => byDate.get(date) ?? { date, credits: null });
}

function renderCreditsMetric(fontSize) {
  const rows = periodCreditRows(state.tokenUsageDailySummary);
  const measured = rows.filter(row => Number.isFinite(row.credits));
  const total = measured.length ? measured.reduce((sum, row) => sum + row.credits, 0) : null;
  let note = 'Current period';
  if (state.tokenUsageCreditsError) note = 'Unavailable';
  else if (state.isTokenUsageCreditsLoading) note = 'Updating...';
  else if (!measured.length && rows.some(row => row.discontinuity)) note = 'Counter changed';
  else if (!measured.length) note = rows.some(row => row.from) ? 'Collecting samples' : 'No samples';
  else if (rows.length === 1 && measured[0].partial) {
    note = 'Partial \u00b7 ' + measured[0].from + '\u2013' + measured[0].to;
  } else if (measured.length < rows.length || measured.some(row => row.partial)) {
    note = 'Partial \u00b7 ' + measured.length + '/' + rows.length + ' days';
  }
  return `<div class="metric-card" data-credits-summary="${escapeHtml(fontSize)}">
    <div class="metric-label">
      <span class="metric-dot" style="background-color: var(--color-green-accent);"></span>
      <span>Credits</span>
    </div>
    <div class="metric-value" style="${fontSize ? 'font-size: ' + escapeHtml(fontSize) : ''}">${formatCreditValue(total)}</div>
    <div class="metric-note">${escapeHtml(note)}</div>
  </div>`;
}

function renderCreditsTrend(daily) {
  const history = state.tokenUsageCredits;
  const days = periodCreditRows(daily).map(row => ({ date: row.date, ...creditDay(row) }));
  const series = [
    { id: 'account', label: 'GitHub account', color: 'var(--color-green-accent)',
      values: days.map(day => day.credits), notes: days.map(day => day.accountNote) },
    { id: 'usd', label: 'Copilot USD \u00d7 100', color: 'var(--color-blue-accent)',
      values: days.map(day => day.cost), notes: days.map(day => day.costNote) },
  ];
  const loading = state.isTokenUsageLoading || state.isTokenUsageCreditsLoading;
  const notice = state.isTokenUsageCreditsLoading ? 'Updating GitHub account...' : history?.cost_error;
  return renderTrendPanel({ key: 'credits', title: 'Copilot Credits per Day', series, days,
    range: daily?.range || state.tokenUsageSummary?.range, formatBucket: day => formatChartDate(day.date),
    loading, ready: Boolean(history), error: state.tokenUsageCreditsError, notice });
}

export const usageTrendScript = `const totalTrendMetric = Symbol('total');
const modelDailyTrendState = {
  'output-speed': { metric: null, day: null }, cost: { metric: null, day: null }, credits: { metric: null, day: null },
};\n` + [formatModelTrendValue, modelTrendColor, handleModelDailyTrendClick, renderModelDailyTrend,
  renderTrendPanel, renderModelDailyTrendChart, renderOutputSpeedTrend, renderCostTrend,
  formatCreditValue, creditDay, periodCreditRows, renderCreditsMetric, renderCreditsTrend].map(String).join('\n');
