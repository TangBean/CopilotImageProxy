import { Window } from 'happy-dom';
import { createTrendChart } from '../../src/usage-trends.mjs';

export const textOf = node => node.textContent;
export const marked = (root, attribute) => [...root.querySelectorAll('[data-' + attribute + ']')];
export const find = (root, attribute, value = '') => marked(root, attribute)
  .find(node => node.getAttribute('data-' + attribute) === value);

export function viewer(metric = 'output-speed') {
  const window = new Window();
  const { document } = window;
  const { panel, update } = createTrendChart(document, metric);
  document.body.append(panel);
  return {
    root: panel,
    render(summary, options = {}) {
      document.documentElement.lang = options.lang ?? 'en';
      update({ summary, ...options });
      return panel;
    },
    interact(kind, value, event = 'click') {
      find(panel, metric + '-' + kind, value).dispatchEvent(new window.Event(event));
    },
    get values() { return textOf(find(panel, metric + '-values')); },
    get tooltips() { return [...panel.querySelectorAll('title')].map(textOf); },
    get active() { return marked(panel, metric + '-active-day')[0].getAttribute('data-' + metric + '-active-day'); },
    get lines() {
      return marked(panel, metric + '-model').map(group => {
        const path = group.querySelector('path');
        const dots = [...group.querySelectorAll('circle')].map(dot => ({
          x: Number(dot.getAttribute('cx')), y: Number(dot.getAttribute('cy')), radius: Number(dot.getAttribute('r')),
        }));
        return {
          model: group.getAttribute('data-' + metric + '-model'),
          path: path.getAttribute('d'), color: path.getAttribute('stroke'), dots,
        };
      });
    },
  };
}

export function hourlySummary(values = {}, start = Date.parse('2026-11-08T16:00:00Z')) {
  return {
    period: 'today', range: { start_ms: start, end_ms: start + 12.5 * 3600000 }, byModel: [],
    hours: Array.from({ length: 24 }, (_, hour) => ({
      hour: `${String(hour).padStart(2, '0')}:00`,
      start_ms: start + hour * 3600000, end_ms: start + (hour + 1) * 3600000,
      byModel: Object.entries(values[hour] || {}).map(([model, speed]) => ({ model, output_tokens_per_second: speed })),
    })),
  };
}
