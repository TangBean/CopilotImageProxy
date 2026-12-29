import { createSessionTitleReader } from './session-titles.mjs';
import { createUsageHourlyReader, getUsagePeriod, parseRelativeDayPeriod, readUsageRange, resolveRelativeDayRange, UsageRangeError } from './usage-range.mjs';
import { readUsageResponse, UsageResponseError } from './usage-response.mjs';
import { consoleAsset, consolePage, consolePages } from './usage-viewer.mjs';

const rangePaths = new Set(['/token-usage', '/token-usage/daily', '/token-usage/events', '/token-usage/sessions', '/token-usage/traces']);
const scopeHeader = 'x-api-key-usage-isolated';

function usageHeaders(origin, preflight) {
  const headers = { vary: 'Origin', 'cache-control': 'no-store', 'access-control-expose-headers': scopeHeader };
  if (preflight) {
    headers['access-control-allow-methods'] = 'GET';
    headers['access-control-allow-headers'] = 'content-type, authorization, x-api-key';
  }
  try {
    const url = new URL(origin);
    if (url.origin === origin && ['http:', 'https:'].includes(url.protocol) &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      headers['access-control-allow-origin'] = origin;
    }
  } catch { /* Missing or invalid origins get no cross-origin read permission. */ }
  return headers;
}

function jsonReply(status, headers, value) {
  return { status, headers: { ...headers, 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(value) };
}

export function usageErrorReply(error, headers) {
  let detail;
  if (error instanceof UsageRangeError) detail = { type: error.type, message: error.message };
  else if (error instanceof UsageResponseError) detail = { code: error.code, message: error.message };
  else return null;
  return { ...jsonReply(error.status, headers, { error: detail }), error: detail.type ?? detail.code };
}

function responseType(incoming) {
  return String(incoming.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
}

function isUncompressed(incoming) {
  const encoding = String(incoming.headers['content-encoding'] || '').trim().toLowerCase();
  return !encoding || encoding === 'identity';
}

function redirectViewer(params, period) {
  const query = new URLSearchParams();
  if (period) query.set('period', parseRelativeDayPeriod(period) ?? period);
  if (params.has('tab')) query.set('tab', params.get('tab'));
  const location = '/console/usage' + (query.size ? '?' + query : '');
  return { reply: { status: 302, headers: { location, 'cache-control': 'no-store' } } };
}

// Never substitute a global SQLite result for a filter introduced by a new Console.
function validateLocalFilters(params, route, admin) {
  const supported = new Set(['period']);
  if (admin) supported.add('api_key_id');
  if (admin && route !== '/token-usage/traces') {
    supported.add('upstream_provider');
    supported.add('upstream_credential');
  }
  if (['/token-usage/events', '/token-usage/sessions', '/token-usage/traces'].includes(route)) {
    supported.add('page');
    supported.add('page_size');
  }
  if (route === '/token-usage/traces') {
    supported.add('trace_id');
    supported.add('outcome');
  }
  for (const key of params.keys()) {
    if (!supported.delete(key)) {
      throw new UsageRangeError(400, 'invalid_request_error', 'Unsupported or repeated local usage filter.');
    }
  }
}

function localUsageRoute(read, headers, { preflight, admin, traces }) {
  if (preflight) return { reply: { status: 204, headers } };
  return {
    upstreamPath: `${admin ? '/admin' : ''}/token-usage/${traces ? 'traces' : 'events'}?period=today&page_size=1`, headers,
    async readResponse(incoming, relayHeaders, signal) {
      const isolation = incoming.headers[scopeHeader];
      if (isolation !== undefined) headers[scopeHeader] = isolation;
      if (incoming.statusCode < 200 || incoming.statusCode >= 300) {
        for (const name of Object.keys(relayHeaders)) if (name.startsWith('access-control-')) delete relayHeaders[name];
        Object.assign(relayHeaders, headers);
        return null;
      }
      if (isolation !== undefined && isolation !== 'false') {
        incoming.destroy();
        return usageErrorReply(new UsageRangeError(403, 'usage_scope_unavailable',
          'This dashboard feature uses local data and is unavailable for isolated API keys.'), headers);
      }
      if (incoming.statusCode !== 200 || !/(?:\/|\+)json$/.test(responseType(incoming)) || !isUncompressed(incoming)) {
        throw new UsageRangeError(502, 'usage_scope_unavailable', 'Expected an uncompressed 200 JSON Today usage response from upstream.');
      }
      const page = await readUsageResponse(incoming, { signal });
      const valid = traces ? Number.isSafeInteger(page.total) && page.total >= 0 :
        page.period === 'today' && Number.isSafeInteger(page.range?.start_ms) && Number.isSafeInteger(page.range?.end_ms);
      if (!valid || !Array.isArray(page.items)) {
        throw new UsageRangeError(502, 'usage_scope_unavailable', 'Upstream did not return a valid Today usage page.');
      }
      const usage = await read(page.range, signal);
      signal.throwIfAborted();
      return jsonReply(200, headers, usage);
    },
  };
}

export function createUsageRouter(config) {
  const readTitles = createSessionTitleReader(config.sessionIndexPath);
  const readHourly = createUsageHourlyReader(config);
  return (req, path) => {
    if (req.method === 'GET' && path.startsWith('/__cip/')) return consoleAsset(path);
    const preflight = req.method === 'OPTIONS';
    const canRead = req.method === 'GET' || preflight;
    const admin = path.startsWith('/admin/');
    const route = admin ? path.slice('/admin'.length) : path;
    const traces = route === '/token-usage/traces';
    const scope = { preflight, admin, traces };
    if (route === '/__session-titles') {
      return canRead ? localUsageRoute(readTitles, { 'cache-control': 'no-store' }, scope) : null;
    }
    const page = consolePages.has(path);
    if (!rangePaths.has(route) && route !== '/token-usage/hourly' && path !== '/usage-viewer' && !page) return null;
    const params = new URL(req.url, 'http://localhost').searchParams;
    const headers = admin ? { 'cache-control': 'no-store' } : usageHeaders(req.headers.origin, preflight);
    try {
      const period = getUsagePeriod(params);
      if (route === '/token-usage/hourly') {
        if (period !== null && period !== 'today') throw new UsageRangeError(400, 'invalid_request_error', 'Hourly usage supports period=today only.');
        if (!canRead) throw new UsageRangeError(405, 'invalid_request_error', 'Hourly usage supports GET only.');
        validateLocalFilters(params, route, admin);
        return localUsageRoute((range, signal) => readHourly(range, signal, admin ? params : undefined), headers, scope);
      }
      if (!canRead) {
        parseRelativeDayPeriod(period);
        return null;
      }
      const range = resolveRelativeDayRange(period, config.usageTimezone);
      if (path === '/usage-viewer') return preflight ? null : redirectViewer(params, period);
      if (page) {
        const relative = parseRelativeDayPeriod(period);
        return preflight ? null : {
          upstreamPath: req.url,
          readResponse: (incoming, headers, signal) => consolePage(incoming, headers, signal, relative),
        };
      }
      if (range === null) return null;
      if (traces && !admin && params.has('export')) return { reply: { status: 404, headers } };
      validateLocalFilters(params, route, admin);
      const read = (_upstreamRange, signal) => readUsageRange(path, params, range, config.sqliteDbPath, { signal });
      return localUsageRoute(read, headers, scope);
    } catch (error) {
      const reply = usageErrorReply(error, headers);
      if (!reply) throw error;
      return { reply };
    }
  };
}
