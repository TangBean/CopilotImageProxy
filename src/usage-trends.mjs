const total = Symbol('total');
const height = 220, left = 48, top = 16, bottom = height - 34;
const palette = [
  'var(--color-chart-input)', 'var(--color-chart-output)',
  'var(--color-chart-cache-read)', 'var(--color-chart-cache-write)',
  'light-dark(#7c3aed, #a78bfa)', 'light-dark(#db2777, #f472b6)',
  'light-dark(#dc2626, #f87171)', 'light-dark(#0d9488, #2dd4bf)',
  'light-dark(#4f46e5, #818cf8)', 'light-dark(#65a30d, #a3e635)',
  'light-dark(#c2410c, #fb923c)', 'light-dark(#a21caf, #e879f9)',
];
const formatter = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 6, useGrouping: false });
const ticks = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 3, useGrouping: false });
const format = value => value === null ? '—' : formatter.format(value);
const labels = {
  en: {
    speed: 'Output speed (tokens/s)', cost: 'Cost (USD)', total: 'Total', all: 'All',
    empty: 'No token usage', loading: 'Loading…', failed: 'Unable to load usage. Refresh to try again.',
    isolated: 'Hourly speed is unavailable for isolated API keys.',
  },
  zh: {
    speed: '输出速度 (tokens/s)', cost: '费用 (USD)', total: '总计', all: '全部',
    empty: '暂无用量', loading: '加载中…', failed: '无法加载用量，请刷新重试。',
    isolated: '按 API Key 隔离时无法查看全局小时速度。',
  },
};

function modelColor(colors, model) {
  if (colors.has(model)) return colors.get(model);
  let hash = 2166136261;
  for (const char of model) hash = Math.imul(hash ^ char.codePointAt(0), 16777619) >>> 0;
  const used = new Set(colors.values());
  let color = palette[hash % 4];
  if (used.has(color)) color = palette.find(value => !used.has(value));
  if (!color) {
    const hue = (colors.size * 137.508) % 360;
    color = `light-dark(hsl(${hue} 68% 40%), hsl(${hue} 75% 68%))`;
  }
  colors.set(model, color);
  return color;
}

function usd(row) {
  if (!Array.isArray(row?.costs)) return null;
  const cost = row.costs.find(item => item?.currency === 'USD');
  if (Number.isFinite(cost?.amount)) return cost.amount;
  return Number.isFinite(cost?.total_cost_nanos) ? cost.total_cost_nanos / 1e9 : null;
}

function buildSeries(summary, hourly, cost, colors, text) {
  const buckets = (hourly ? summary?.hours : summary?.days) ?? [];
  const dates = buckets.map(bucket => hourly ? String(bucket.start_ms) : bucket.date);
  const labels = buckets.map(bucket => hourly ? bucket.hour : bucket.date.split('-').slice(1).join('/'));
  const models = new Set((summary?.byModel ?? []).map(row => row.model));
  const rows = buckets.map(bucket => {
    const values = new Map();
    for (const row of bucket.byModel ?? []) {
      models.add(row.model);
      const value = cost ? usd(row) : row.output_tokens_per_second;
      if (Number.isFinite(value)) values.set(row.model, value);
    }
    return values;
  });
  const series = [...models].filter(model => typeof model === 'string').sort().map(model => ({
    id: model, label: model, color: modelColor(colors, model), values: rows.map(row => row.get(model) ?? null),
  }));
  if (cost) series.unshift({
    id: total, label: text.total, color: 'var(--color-ink)', values: buckets.map(bucket => usd(bucket.totals)),
  });
  const empty = !dates.length || (!hourly && !models.size && !series.some(line => line.values.some(v => v !== null)));
  return { series, labels, dates, empty };
}

export function createTrendChart(document, metric, colors = new Map()) {
  const cost = metric === 'cost';
  const attr = name => `data-${metric}-${name}`;
  function html(tag, className, content) {
    const node = document.createElement(tag);
    node.className = className;
    if (content !== undefined) node.textContent = content;
    return node;
  }
  function svg(tag, attributes, content) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    if (content !== undefined) node.textContent = content;
    return node;
  }

  const panel = html('div', 'mt-3 overflow-hidden rounded-lg border border-line-soft');
  panel.setAttribute(attr('panel'), '');
  const styles = html('style', '', `
    @supports selector(:has(:focus-visible)) {
      [${attr('chart')}] rect:focus { outline: none; }
      [${attr('chart')}]:has(:focus-visible) [data-focus-guide] { visibility: visible; }
    }
    [${attr('chart')}] circle[data-highlighted] {
      r: 4.75px;
      stroke: var(--color-surface);
      stroke-width: 1.75;
    }
  `);
  const header = html('div', 'flex items-center bg-sunken px-2.5 py-1.5');
  const title = html('span', 'text-[13px] font-semibold text-ink-soft');
  title.id = metric + '-title';
  header.append(title);
  const body = html('div', 'min-h-64 px-2.5 py-2');
  const chart = html('div', '');
  const legend = html('div', 'mt-1 flex flex-wrap gap-2');
  legend.setAttribute(attr('legend'), '');
  const values = html('div', 'mt-2 flex flex-wrap gap-2 rounded-md bg-sunken px-2.5 py-2 text-[13px] text-ink-soft');
  values.setAttribute(attr('values'), '');
  panel.append(styles, header, body);

  let width = 720;
  let model = null;
  let date = null;
  let data;
  let text;

  function plot() {
    const right = width - 16;
    const visible = data.series.filter(line => model === null || line.id === model);
    let latest = data.dates.length - 1;
    let max = 0;
    for (let index = 0; index < data.dates.length; index++) {
      for (const line of visible) {
        const value = line.values[index];
        if (value === null) continue;
        latest = index;
        max = Math.max(max, value);
      }
    }
    const ceiling = max || 1;
    const step = (right - left) / Math.max(1, data.dates.length - 1);
    const x = index => data.dates.length === 1 ? (right + left) / 2 : left + step * index;
    const y = value => bottom - Math.max(0, value) / ceiling * (bottom - top);
    const graph = svg('svg', {
      [attr('chart')]: '', class: 'h-56 w-full', viewBox: `0 0 ${width} ${height}`,
      role: 'img', 'aria-labelledby': title.id,
    });
    const tick = { 'font-size': 11, fill: 'var(--color-ink-faint)', 'font-variant-numeric': 'tabular-nums' };
    for (const ratio of [0, 0.25, 0.5, 0.75, 1]) {
      const value = ceiling * ratio;
      const label = ticks.format(value);
      graph.append(svg('line', { x1: left, x2: right, y1: y(value), y2: y(value), stroke: 'var(--color-line)' }),
        svg('text', { ...tick, x: left - 8, y: y(value) + 4, 'text-anchor': 'end' },
          label.length > 6 ? value.toExponential(1) : label));
    }
    const labelCount = Math.max(2, Math.min(6, Math.floor((right - left) / 60)));
    const interval = Math.max(1, Math.ceil(data.dates.length / labelCount));
    data.labels.forEach((label, index) => {
      const remaining = data.dates.length - 1 - index;
      if (remaining && (index % interval || remaining < interval / 2)) return;
      graph.append(svg('text', { ...tick, x: x(index), y: height - 10, 'text-anchor': 'middle' }, label));
    });
    const guide = { y1: top, y2: bottom, 'stroke-dasharray': '4 4' };
    const marker = svg('line', { ...guide, stroke: 'var(--color-ink-faint)', 'stroke-opacity': 0.55 });
    const focusGuide = svg('line', {
      ...guide, 'data-focus-guide': '', stroke: 'var(--color-accent)', 'stroke-width': 2, visibility: 'hidden',
    });
    graph.append(marker, focusGuide);
    const points = data.dates.map(() => []);
    for (const line of visible) {
      const group = svg('g', line.id === total ? { 'data-cost-total-series': '' } : { [attr('model')]: line.id });
      let path = '';
      line.values.forEach((value, index) => {
        if (value === null) return;
        const command = index && line.values[index - 1] !== null ? 'L' : 'M';
        path += `${command}${x(index)},${y(value)} `;
        const point = svg('circle', { cx: x(index), cy: y(value), r: 2.5, fill: line.color });
        points[index].push(point);
        group.append(point);
      });
      group.prepend(svg('path', {
        d: path, fill: 'none', stroke: line.color, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'stroke-width': 2.25,
      }));
      graph.append(group);
    }

    const readings = index => visible.map(line => `${line.label}: ${format(line.values[index])}`);
    let highlighted = [];
    function show(index) {
      for (const point of highlighted) point.removeAttribute('data-highlighted');
      highlighted = points[index];
      for (const point of highlighted) point.setAttribute('data-highlighted', '');
      marker.setAttribute('transform', `translate(${x(index)})`);
      marker.setAttribute(attr('active-day'), data.dates[index]);
      values.replaceChildren(html('span', 'font-semibold text-ink', data.labels[index]));
      for (const reading of readings(index)) {
        const span = html('span', '', reading);
        span.style.overflowWrap = 'anywhere';
        values.append(span);
      }
    }
    data.dates.forEach((day, index) => {
      const start = Math.max(left, x(index) - step / 2);
      const end = Math.min(right, x(index) + step / 2);
      const tooltip = [data.labels[index], ...readings(index)].join('\n');
      const target = svg('rect', {
        [attr('day')]: day, x: start, y: top, width: end - start, height: bottom - top,
        class: 'cursor-pointer', fill: 'transparent', tabindex: 0, 'aria-label': tooltip,
      });
      const select = () => { date = day; show(index); };
      for (const event of ['click', 'focus', 'mouseenter']) target.addEventListener(event, select);
      target.addEventListener('focus', () => focusGuide.setAttribute('transform', `translate(${x(index)})`));
      target.append(svg('title', {}, tooltip));
      graph.append(target);
    });
    const index = data.dates.indexOf(date);
    show(index >= 0 ? index : latest);
    chart.replaceChildren(graph, legend, values);
  }

  function filters() {
    legend.replaceChildren();
    for (const line of [{ id: null, label: text.all }, ...data.series]) {
      const button = html('button', 'inline-flex max-w-full items-center gap-1.5 rounded-md border border-line px-2 py-1 text-[13px]');
      button.type = 'button';
      if (line.id === null) button.setAttribute(attr('all'), '');
      else if (line.id === total) button.setAttribute('data-cost-total', '');
      else button.setAttribute(attr('metric'), line.id);
      if (line.color) {
        const dot = html('span', 'h-2 w-2 shrink-0 rounded-full');
        dot.style.backgroundColor = line.color;
        button.append(dot);
      }
      const name = html('span', '', line.label);
      name.style.overflowWrap = 'anywhere';
      button.append(name);
      button.addEventListener('click', () => {
        model = line.id;
        highlight();
        plot();
      });
      legend.append(button);
    }
    highlight();
  }

  function highlight() {
    const selected = data.series.findIndex(line => line.id === model) + 1;
    Array.from(legend.children).forEach((button, index) => {
      const active = index === selected;
      button.setAttribute('aria-pressed', String(active));
      for (const name of ['bg-sunken', 'font-semibold', 'text-ink']) button.classList.toggle(name, active);
      for (const name of ['bg-surface', 'text-ink-soft', 'hover:bg-sunken']) button.classList.toggle(name, !active);
    });
  }

  function update({ summary, error, loading = false, hourly = false }) {
    text = document.documentElement.lang.startsWith('zh') ? labels.zh : labels.en;
    title.textContent = cost ? text.cost : text.speed;
    if (error || (loading && !summary)) {
      const status = html('div', error ? 'text-red-600 dark:text-red-400' : 'text-ink-faint',
        error ? text[error] ?? text.failed : text.loading);
      status.setAttribute('role', error ? 'alert' : 'status');
      body.replaceChildren(status);
      return;
    }
    data = buildSeries(summary, hourly, cost, colors, text);
    if (!data.series.some(line => line.id === model)) model = null;
    if (!data.dates.includes(date)) date = null;
    if (data.empty) {
      body.replaceChildren(html('div', 'text-ink-faint', text.empty));
      return;
    }
    chart.classList.toggle('opacity-60', loading);
    filters();
    plot();
    body.replaceChildren(chart);
  }

  const Observer = document.defaultView.ResizeObserver;
  const observer = Observer && new Observer(([entry]) => {
    const next = Math.max(240, Math.min(720, Math.floor(entry.contentRect.width)));
    if (width === next) return;
    width = next;
    if (body.contains(chart)) plot();
  });
  observer?.observe(body);
  return { panel, update, dispose: () => observer?.disconnect() };
}
