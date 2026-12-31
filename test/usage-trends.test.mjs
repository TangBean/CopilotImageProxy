import assert from 'node:assert/strict';
import test from 'node:test';
import { find, hourlySummary, marked, textOf, viewer } from './helpers/usage-trends.mjs';

const day = (date, values) => ({
  date, byModel: Object.entries(values).map(([model, speed]) => ({ model, output_tokens_per_second: speed })),
});
const summary = (...days) => ({ days, byModel: [] });

test('speed matches the Console trend layout, theme, translated title and focus controls', () => {
  const data = summary(day('2026-11-03', { alpha: 14.5, beta: 22 }));
  const view = viewer();
  const root = view.render(data);
  assert.match(root.className, /rounded-lg border border-line-soft/);
  const svg = find(root, 'output-speed-chart');
  assert.equal(svg.getAttribute('class'), 'h-56 w-full');
  assert.equal(svg.getAttribute('viewBox'), '0 0 720 220');
  assert.equal(svg.querySelector('line').getAttribute('stroke'), 'var(--color-line)');
  assert.equal(textOf(root.querySelector('#' + svg.getAttribute('aria-labelledby'))), 'Output speed (tokens/s)');
  assert.equal(textOf(root).split('tokens/s').length, 2);
  assert.equal(root.querySelectorAll('select').length, 0);
  assert.equal(root.querySelectorAll('aside').length, 0);
  const legend = find(root, 'output-speed-legend');
  assert.deepEqual([...legend.querySelectorAll('button')].map(textOf), ['All', 'alpha', 'beta']);
  assert.equal(Number(root.querySelector('rect').getAttribute('tabindex')), 0);
  view.render(data, { lang: 'zh' });
  assert.equal(textOf(root.querySelector('#output-speed-title')), '输出速度 (tokens/s)');
});

test('daily speeds cover every model without reading aggregate speed fields', () => {
  const view = viewer();
  view.render({
    byModel: [{ model: 'alpha', output_tokens_per_second: 999 }],
    totals: { output_tokens_per_second: 888 },
    days: [
      { ...day('2026-11-02', { alpha: 12 }), totals: { output_tokens_per_second: 1000 } },
      day('2026-11-03', { alpha: 18, 'day-only-model': 3 }),
    ],
  });
  assert.deepEqual(view.lines.map(line => line.model), ['alpha', 'day-only-model']);
  assert.deepEqual(view.tooltips, ['11/02\nalpha: 12\nday-only-model: —', '11/03\nalpha: 18\nday-only-model: 3']);
});

test('model buttons rescale the plot and keep all other buttons available', () => {
  const view = viewer();
  view.render(summary(day('2026-11-02', { alpha: 1, beta: 100 }), day('2026-11-03', { alpha: 2, beta: 200 })));
  const initial = view.lines;
  view.interact('metric', 'alpha');
  assert.deepEqual(view.lines.map(line => line.model), ['alpha']);
  assert.equal(find(view.root, 'output-speed-metric', 'alpha').getAttribute('aria-pressed'), 'true');
  assert.equal(find(view.root, 'output-speed-all').getAttribute('aria-pressed'), 'false');
  assert.ok(view.lines[0].dots[1].y < initial[0].dots[1].y);
  assert.deepEqual(view.tooltips, ['11/02\nalpha: 1', '11/03\nalpha: 2']);
  assert.match(textOf(find(view.root, 'output-speed-legend')), /beta/);
  assert.doesNotMatch(view.values, /beta/);
  view.interact('all');
  assert.deepEqual(view.lines, initial);
});

test('empty, reserved and markup-like model names are distinct text values', () => {
  const view = viewer();
  const names = ['', '__all__', '__proto__', 'constructor', 'All', 'x"><img src=x onerror=alert(1)>中文'];
  view.render(summary(day('2026-11-03', Object.fromEntries(names.map((name, index) => [name, index + 1])))));
  for (const model of names) {
    view.interact('metric', model);
    assert.deepEqual(view.lines.map(line => line.model), [model]);
  }
  assert.equal(view.root.querySelectorAll('img').length, 0);
  assert.ok(view.values.includes(names.at(-1)));
  view.interact('all');
  assert.equal(view.lines.length, names.length);
});

test('latest visible measurement, pointer, keyboard and explicit day selection survive refresh until invalid', () => {
  const view = viewer();
  const data = summary(
    day('2026-11-01', { alpha: 0, beta: 1 }),
    day('2026-11-02', { alpha: null, beta: 8 }),
    day('2026-11-03', { alpha: null, beta: null }),
  );
  view.render(data);
  assert.equal(view.active, '2026-11-02');
  view.interact('metric', 'alpha');
  assert.equal(view.active, '2026-11-01');
  view.interact('day', '2026-11-02', 'mouseenter');
  assert.equal(view.active, '2026-11-02');
  view.interact('day', '2026-11-01', 'focus');
  assert.equal(view.active, '2026-11-01');
  view.interact('day', '2026-11-03');
  view.render(structuredClone(data));
  assert.equal(view.active, '2026-11-03');
  assert.match(view.values, /alpha: —/);
  view.render(summary(...data.days.slice(0, 2)));
  assert.equal(view.active, '2026-11-01');
  view.render(summary(day('2026-11-04', { beta: null }), day('2026-11-05', { beta: null })));
  assert.equal(view.active, '2026-11-05');
  assert.equal(find(view.root, 'output-speed-all').getAttribute('aria-pressed'), 'true');
});

test('keyboard focus uses a guide while the highlighted points follow the current reading', () => {
  const view = viewer();
  const root = view.render(summary(
    day('2026-11-01', { alpha: 0, beta: 4 }),
    day('2026-11-02', { alpha: null, beta: 3 }),
    day('2026-11-03', { alpha: null, beta: null }),
  ));
  const window = root.ownerDocument.defaultView;
  const first = find(root, 'output-speed-day', '2026-11-01');
  first.focus();
  const guide = find(root, 'focus-guide');
  const marker = find(root, 'output-speed-active-day', '2026-11-01');
  const position = marker.getAttribute('transform');
  assert.equal(window.getComputedStyle(first).outlineStyle, 'none');
  assert.equal(window.getComputedStyle(guide).visibility, 'visible');
  assert.equal(guide.getAttribute('transform'), position);
  assert.equal(marked(root, 'highlighted').length, 2);

  view.interact('day', '2026-11-02', 'mouseenter');
  assert.equal(guide.getAttribute('transform'), position);
  assert.notEqual(marker.getAttribute('transform'), position);
  const highlighted = marked(root, 'highlighted');
  assert.equal(highlighted.length, 1);
  assert.equal(highlighted[0], find(root, 'output-speed-model', 'beta').lastElementChild);
  view.interact('day', '2026-11-03');
  assert.equal(marked(root, 'highlighted').length, 0);
});

test('null and invalid speeds break lines while measured zero retains its point', () => {
  const view = viewer();
  const values = [2, null, 3, undefined, 0, NaN, Infinity, -Infinity, 4, 5];
  view.render(summary(...values.map((speed, index) =>
    day(`2026-11-${String(index + 1).padStart(2, '0')}`, { alpha: speed }))));
  const [line] = view.lines;
  assert.equal(line.dots.length, 5);
  assert.equal(line.path.match(/M/g).length, 4);
  assert.equal(line.path.match(/L/g).length, 1);
  assert.ok(line.dots.every(({ x, y, radius }) => Number.isFinite(x) && Number.isFinite(y) && radius === 2.5));
  for (const index of [1, 3, 5, 6, 7]) assert.match(view.tooltips[index], /alpha: —$/);
  assert.match(view.tooltips[4], /alpha: 0$/);
  assert.equal(line.dots[2].y, Math.max(...line.dots.map(dot => dot.y)));
});

test('single points are visible and centered, including zero and tiny values', () => {
  const view = viewer();
  for (const speed of [0, 1e-9, 12.75]) {
    const root = view.render(summary(day('2026-11-03', { alpha: speed })));
    const [line] = view.lines;
    assert.equal(line.dots.length, 1);
    assert.match(line.path, /^M[^L]+$/);
    const grid = root.querySelector('line');
    assert.equal(line.dots[0].x, (Number(grid.getAttribute('x1')) + Number(grid.getAttribute('x2'))) / 2);
  }
});

test('unavailable, loading, empty and failed speed results cannot be confused with zero or stale data', () => {
  const view = viewer();
  for (const empty of [undefined, summary(), summary(day('2026-11-03', {}))]) {
    assert.match(textOf(view.render(empty)), /No token usage/);
    assert.equal(view.lines.length, 0);
  }
  assert.equal(textOf(view.render(null, { loading: true }).querySelector('[role=status]')), 'Loading…');
  const data = summary(day('2026-11-03', { alpha: null }));
  view.render(data);
  assert.equal(view.lines[0].path, '');
  assert.equal(view.lines[0].dots.length, 0);
  assert.deepEqual(view.tooltips, ['11/03\nalpha: —']);
  assert.match(view.values, /alpha: —/);
  view.render(data, { loading: true });
  assert.equal(find(view.root, 'output-speed-chart').parentElement.className, 'opacity-60');
  view.render(data, { error: '<failed>' });
  assert.equal(textOf(view.root.querySelector('[role=alert]')), 'Unable to load usage. Refresh to try again.');
  assert.equal(marked(view.root, 'output-speed-chart').length, 0);
});

test('lifetime retains every day, historical models and extreme speed values', () => {
  const days = Array.from({ length: 366 }, (_, index) => {
    const date = new Date(Date.UTC(2025, 0, index + 1)).toISOString().slice(0, 10);
    return day(date, index === 181 ? { frequent: 5, rare: 1e12 } : { frequent: 5 });
  });
  const view = viewer();
  view.render({ byModel: [{ model: 'frequent' }], days });
  assert.deepEqual(view.lines.map(line => line.model), ['frequent', 'rare']);
  assert.equal(view.lines[0].dots.length, 366);
  assert.equal(view.lines[1].dots.length, 1);
  assert.equal(view.tooltips.length, 366);
  assert.match(view.tooltips[181], /rare: 1000000000000$/);
  assert.ok(view.lines[1].dots[0].y < view.lines[0].dots[181].y);
  assert.match(textOf(view.root), /1\.0e\+12/);
});

test('colors follow names across data reordering and long models wrap without truncation', () => {
  const view = viewer();
  const names = Array.from({ length: 40 }, (_, index) => `provider-${index}-${'very-long-name-'.repeat(8)}`);
  view.render(summary(day('2026-11-03', Object.fromEntries(names.map((name, index) => [name, index + 1])))));
  const colors = new Map(view.lines.map(line => [line.model, line.color]));
  assert.equal(colors.size, names.length);
  assert.equal(new Set(colors.values()).size, names.length);
  assert.match(find(view.root, 'output-speed-legend').className, /flex-wrap/);
  for (const name of names) {
    const button = find(view.root, 'output-speed-metric', name);
    assert.equal(button.lastElementChild.style.overflowWrap, 'anywhere');
    assert.equal(textOf(button), name);
    assert.ok(view.tooltips[0].includes(name));
  }
  view.render(summary(day('2026-11-03', { [names[2]]: 1, [names[0]]: 2, other: 3 })));
  for (const line of view.lines.filter(line => line.model !== 'other')) assert.equal(line.color, colors.get(line.model));
});

test('Today uses the same controls and all 24 hourly buckets with gaps and measured zeros', () => {
  const data = hourlySummary({ 0: { beta: 100 }, 2: { alpha: 12 }, 3: { alpha: 13 },
    5: { alpha: 0 }, 9: { alpha: null }, 12: { alpha: 30 } });
  const view = viewer();
  view.render(data, { hourly: true });
  const [alpha] = view.lines;
  assert.equal(alpha.dots.length, 4);
  assert.equal(alpha.path.match(/M/g).length, 3);
  assert.equal(alpha.path.match(/L/g).length, 1);
  const titles = view.tooltips;
  assert.equal(titles.length, 24);
  for (let hour = 0; hour < 24; hour++) {
    assert.ok(titles[hour].startsWith(`${String(hour).padStart(2, '0')}:00\n`));
    if (hour > 12) assert.match(titles[hour], /alpha: —\nbeta: —$/);
  }
  assert.match(textOf(view.root), /00:00.*23:00/);
  assert.match(view.values, /12:00.*alpha: 30/);
  view.interact('metric', 'beta');
  assert.match(view.values, /00:00.*beta: 100/);
  view.interact('day', String(data.hours[9].start_ms));
  assert.match(view.values, /09:00.*beta: —/);
  view.interact('all');
  assert.equal(view.lines.length, 2);
  view.render(hourlySummary({ 12: { alpha: 31 } }, data.range.start_ms + 86400000), { hourly: true });
  assert.match(view.values, /12:00.*alpha: 31/);
});

test('empty or unavailable hours retain the entire axis without invented points', () => {
  const view = viewer();
  for (const data of [hourlySummary(), hourlySummary({ 0: { alpha: null }, 12: { alpha: null } })]) {
    view.render(data, { hourly: true });
    assert.equal(view.tooltips.length, 24);
    assert.equal(view.root.querySelectorAll('circle').length, 0);
    assert.match(textOf(view.root), /00:00.*23:00/);
  }
});
