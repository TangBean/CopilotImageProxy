import assert from 'node:assert/strict';
import test from 'node:test';
import { find, marked, textOf, viewer } from './helpers/usage-trends.mjs';

const usd = amount => ({ currency: 'USD', amount });
const day = (date, costs) => ({ date, byModel: Object.entries(costs).map(([model, costs]) => ({ model, costs })) });
const summary = (...days) => ({ days, byModel: [] });

test('cost follows amount precedence, nanos fallback, measured zero, and USD only', () => {
  const view = viewer('cost');
  view.render(summary(day('2026-11-03', {
    amount: [{ currency: 'USD', amount: 0.125, total_cost_nanos: 9000000000 }],
    nano: [{ currency: 'USD', total_cost_nanos: 1 }],
    zero: [usd(0)],
    eur: [{ currency: 'EUR', amount: 8 }],
    mixed: [null, { currency: 'EUR', amount: 999 }, usd(0.25)],
    missing: [], invalid: [usd(NaN)], malformed: {},
  })));
  assert.deepEqual(view.tooltips, ['11/03\nTotal: —\namount: 0.125\neur: —\ninvalid: —\nmalformed: —\nmissing: —\nmixed: 0.25\nnano: 0.000000001\nzero: 0']);
  assert.equal(view.root.querySelectorAll('circle').length, 4);
  assert.doesNotMatch(textOf(view.root), /NaN|Infinity|999/);
  assert.equal(textOf(view.root.querySelector('#cost-title')), 'Cost (USD)');
  assert.equal(textOf(view.root).split('USD').length, 2);
});

test('model filters are independent and cost lines use the corresponding speed colors', () => {
  const data = summary(day('2026-11-03', { alpha: [usd(0.1)], beta: [usd(20)] }));
  const cost = viewer('cost');
  const speed = viewer();
  cost.render(data);
  speed.render(data);
  const colors = view => view.lines.map(({ model, color }) => [model, color]);
  assert.deepEqual(colors(cost), colors(speed));
  cost.interact('metric', 'alpha');
  assert.deepEqual(cost.lines.map(line => line.model), ['alpha']);
  assert.deepEqual(cost.tooltips, ['11/03\nalpha: 0.1']);
  assert.match(cost.values, /alpha: 0.1/);
  assert.doesNotMatch(cost.values, /beta|USD/);
  assert.equal(speed.lines.length, 2);
  cost.interact('all');
  assert.deepEqual(colors(cost), colors(speed));
});

test('absent USD days break the line but zero retains a measured dot', () => {
  const view = viewer('cost');
  view.render(summary(
    day('2026-11-01', { alpha: [usd(1)] }),
    day('2026-11-02', { alpha: null }),
    day('2026-11-03', { alpha: [usd(0)] }),
    day('2026-11-04', { alpha: [{ currency: 'EUR', amount: 4 }] }),
    day('2026-11-05', { alpha: [usd(2)] }),
  ));
  const [line] = view.lines;
  assert.equal(line.path.match(/M/g).length, 3);
  assert.doesNotMatch(line.path, /L/);
  assert.equal(line.dots.length, 3);
  assert.match(view.tooltips[1], /alpha: —$/);
  assert.match(view.tooltips[2], /alpha: 0$/);
  assert.match(view.tooltips[3], /alpha: —$/);
});

test('ordinary fractional USD amounts have decimal ticks and colliding models get distinct colors', () => {
  const view = viewer('cost');
  view.render(summary(day('2026-12-20', {
    'model-alpha': [usd(1.6928471)], 'model-beta': [usd(0.934)],
  })));
  const ticks = [...view.root.querySelectorAll('text')].slice(0, 5).map(textOf);
  assert.deepEqual(ticks, ['0', '0.423', '0.846', '1.27', '1.69']);
  assert.notEqual(view.lines[0].color, view.lines[1].color);
});

test('tiny single USD points display their precision and model names remain text', () => {
  const view = viewer('cost');
  const model = 'model"><img src=x onerror="alert(1)">& </script> 中文';
  for (const amount of [0, 1e-9, 1e-12, 0.000000123456]) {
    view.render(summary(day('2026-11-03', { [model]: [usd(amount)] })));
    assert.equal(view.lines[0].dots.length, 1);
    assert.equal(view.lines[0].dots[0].radius, 2.5);
    assert.equal(view.root.querySelectorAll('img').length, 0);
    assert.equal(textOf(find(view.root, 'cost-metric', model)), model);
    assert.ok(view.values.includes(model));
    if (amount > 0) assert.doesNotMatch(view.tooltips[0], /: 0$/);
    assert.doesNotMatch(view.tooltips[0], /USD/);
  }
});

test('cost retains rare lifetime models and outliers', () => {
  const days = Array.from({ length: 366 }, (_, index) =>
    day(new Date(Date.UTC(2025, 0, index + 1)).toISOString().slice(0, 10),
      index === 181 ? { frequent: [usd(0.1)], rare: [usd(1e12)] } : { frequent: [usd(0.1)] }));
  const view = viewer('cost');
  view.render({ byModel: [{ model: 'frequent' }], days });
  assert.equal(view.tooltips.length, 366);
  assert.match(view.tooltips[181], /rare: 1000000000000$/);
  assert.equal(view.lines[1].dots.length, 1);
});

test('empty costs and errors do not draw stale values', () => {
  const view = viewer('cost');
  for (const empty of [null, summary(), summary(day('2026-11-03', {}))]) {
    assert.match(textOf(view.render(empty)), /No token usage/);
  }
  view.render(summary(day('2026-11-03', { alpha: [usd(123)] })), { error: '<failed>' });
  assert.equal(textOf(view.root.querySelector('[role=alert]')), 'Unable to load usage. Refresh to try again.');
  assert.equal(marked(view.root, 'cost-chart').length, 0);
});

test('Total uses daily USD totals directly, matches the native total color and filters independently', () => {
  const view = viewer('cost');
  view.render({
    totals: { costs: [usd(999)] },
    days: [
      { ...day('2026-11-01', { alpha: [usd(2)] }), totals: { costs: [{ ...usd(10), total_cost_nanos: 9000000000 }] } },
      { ...day('2026-11-02', { alpha: [usd(3)] }), totals: { costs: [{ currency: 'USD', total_cost_nanos: 1 }] } },
      { ...day('2026-11-03', { alpha: [usd(4)] }), totals: { costs: [{ currency: 'EUR', amount: 7 }] } },
      { ...day('2026-11-04', { alpha: [usd(5)] }), totals: { costs: [usd(0)] } },
      day('2026-11-05', { alpha: [usd(6)] }),
    ],
  });
  const color = 'var(--color-ink)';
  assert.equal(find(view.root, 'cost-total').getAttribute('aria-pressed'), 'false');
  assert.equal(find(view.root, 'cost-total').querySelector('span').style.backgroundColor, color);
  assert.equal(view.lines.length, 1);
  view.interact('total');
  assert.equal(find(view.root, 'cost-total').getAttribute('aria-pressed'), 'true');
  assert.equal(view.lines.length, 0);
  assert.equal(view.root.querySelectorAll('circle').length, 3);
  assert.match(view.values, /11\/04.*Total: 0/);
  assert.doesNotMatch(view.values, /alpha|USD/);
  assert.deepEqual(view.tooltips, [
    '11/01\nTotal: 10', '11/02\nTotal: 0.000000001', '11/03\nTotal: —', '11/04\nTotal: 0', '11/05\nTotal: —',
  ]);
  const path = find(view.root, 'cost-total-series').querySelector('path');
  assert.equal(path.getAttribute('stroke'), color);
  assert.equal(path.getAttribute('d').match(/M/g).length, 2);
  assert.equal(path.getAttribute('d').match(/L/g).length, 1);
  view.interact('all');
  assert.equal(view.lines.length, 1);
});

test('Total remains available without model rows and does not collide with a model named Total', () => {
  const view = viewer('cost');
  view.render(summary({ ...day('2026-11-03', { Total: [usd(3)] }), totals: { costs: [usd(5)] } }));
  view.interact('metric', 'Total');
  assert.deepEqual(view.tooltips, ['11/03\nTotal: 3']);
  view.interact('total');
  assert.deepEqual(view.tooltips, ['11/03\nTotal: 5']);
  for (const amount of [0, 1e-9, 8]) {
    view.render(summary({ date: '2026-11-04', totals: { costs: [usd(amount)] } }));
    assert.equal(find(view.root, 'cost-total').getAttribute('aria-pressed'), 'true');
    assert.equal(view.root.querySelectorAll('circle').length, 1);
  }
});
