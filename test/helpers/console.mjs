import { readFileSync } from 'node:fs';
import { Window } from 'happy-dom';
import { installUsageViewer } from '../../src/usage-viewer-client.mjs';
import { hourlySummary } from './usage-trends.mjs';

export const daily = JSON.parse(readFileSync(new URL('../fixtures/usage-daily.json', import.meta.url)));

export function nativeReply(url) {
  const period = url.searchParams.get('period') ?? 'today';
  const relative = period.startsWith('-');
  const range = { ...daily.range };
  if (relative) range.display_label = '2026-11-01 (' + period.replace('day', ' Day') + ')';
  const summary = { ...daily, range, period: relative ? 'custom' : period };
  delete summary.days;
  const path = url.pathname.replace(/^\/admin/, '');
  if (path === '/token-usage/hourly') return hourlySummary({ 10: { 'model-alpha': 41 }, 12: { 'model-beta': 50 } });
  if (path === '/__session-titles') return { 'thread-1': 'Local <test> title', 'thread-2': 'Next thread' };
  if (path === '/token-usage/daily') return { ...summary, days: relative ? daily.days.slice(0, 1) : daily.days };
  if (path === '/token-usage') return summary;
  const page = Number(url.searchParams.get('page')) || 1;
  return { period: summary.period, range, page, items: [{ session_id: 'thread-' + page }] };
}

const markup = `<main>
  <div><select aria-label="Time range">
    <option value="today">Today</option><option value="this_week">This week</option>
    <option value="last_7_days">7 days</option><option value="this_month">This month</option>
    <option value="last_30_days">30 days</option><option value="lifetime">Lifetime</option>
  </select></div>
  <section id="native-trend"><button>Input</button></section>
  <div id="token-usage-breakdown">
    <div role="tablist"></div>
    <div role="tabpanel"><table><tbody><tr><td class="font-mono" title="thread-1">thread-1</td></tr></tbody></table></div>
  </div>
  <table><tbody><tr><td data-field="session_id" title="thread-1">thread-1</td></tr></tbody></table>
</main>`;

export async function dashboard(t, { query = '', admin = false, respond, split = false, html = markup, headers = {} } = {}) {
  const url = 'http://localhost:4142/console' + (admin ? '' : '/usage') + query;
  const window = new Window({ url });
  t.after(() => window.close());
  const { document } = window;
  const calls = [];
  const prefix = admin ? '/admin' : '';
  window.fetch = async (input, init) => {
    const target = new URL(input?.url ?? input, window.location.href);
    const requestHeaders = new Headers(init?.headers ?? input?.headers);
    calls.push({ url: target, headers: requestHeaders, init });
    const reply = await respond?.(target, requestHeaders);
    return reply instanceof Response ? reply : Response.json(reply ?? nativeReply(target));
  };
  await installUsageViewer(window);

  const settle = () => window.happyDOM.waitUntilComplete();
  const params = new URLSearchParams(query);
  const requested = params.get('period');
  const initial = requested === 'week' ? 'last_7_days' : requested === 'month' ? 'last_30_days' : requested;
  let active = 'today';
  let filter = {};
  function send(path, extra = {}) {
    const period = active.startsWith('-') ? 'today' : active;
    const search = new URLSearchParams({ period, ...filter, ...extra });
    return window.fetch(prefix + '/token-usage' + path + '?' + search, { headers });
  }
  function refresh() {
    // The split contract loads both. Newer releases use one summary or daily request.
    if (split || active === 'today') void send('');
    if (split || active !== 'today') void send('/daily');
    void send('/events', { page: 1, page_size: 10 });
    void send('/sessions', { page: 1, page_size: 5 });
  }
  function mount() {
    document.body.innerHTML = html;
    const picker = document.querySelector('select');
    if (!picker) return;
    if (!admin && Array.from(picker.options).some(item => item.value === initial)) active = initial;
    picker.value = active;
    picker.addEventListener('change', () => {
      active = picker.value;
      refresh();
    });
    refresh();
  }
  mount();
  await settle();
  return {
    calls, document, window, settle, send,
    get period() { return document.querySelector('select'); },
    get paths() { return calls.map(call => call.url.pathname); },
    get cells() { return [...document.querySelectorAll('td[title]')].map(cell => cell.textContent); },
    async change(period) {
      this.period.value = period;
      this.period.dispatchEvent(new window.Event('change', { bubbles: true }));
      await settle();
    },
    async refresh(nextFilter = filter) { filter = nextFilter; refresh(); await settle(); },
    async login(nextHeaders) { headers = nextHeaders; mount(); await settle(); },
  };
}
