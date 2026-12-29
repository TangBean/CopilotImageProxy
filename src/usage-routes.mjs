import { createSessionTitleReader } from './session-titles.mjs';
import { identityContentType } from './http-headers.mjs';
import {
  getUsagePeriod, parseRelativeDayPeriod, prepareUsageRead, resolveRelativeDayRange, usageEndpoint,
} from './usage-range.mjs';
import { readUsageResponse, UsageRangeError, UsageResponseError } from './usage-response.mjs';
import { consoleAsset, consolePage, consolePages } from './usage-viewer.mjs';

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

function redirectViewer(params, period) {
  const query = new URLSearchParams();
  if (period) query.set('period', parseRelativeDayPeriod(period) ?? period);
  if (params.has('tab')) query.set('tab', params.get('tab'));
  const location = '/console/usage' + (query.size ? '?' + query : '');
  return { reply: { status: 302, headers: { location, 'cache-control': 'no-store' } } };
}

function localUsageRoute(read, headers, { admin, kind }, preflight) {
  if (preflight) return { reply: { status: 204, headers } };
  const traces = kind === 'traces';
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
      if (incoming.statusCode !== 200 || !/(?:\/|\+)json$/.test(identityContentType(incoming.headers))) {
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
  return (req, path) => {
    if (req.method === 'GET' && path.startsWith('/__cip/')) return consoleAsset(path);
    const preflight = req.method === 'OPTIONS';
    const canRead = req.method === 'GET' || preflight;
    if (path === '/__session-titles' || path === '/admin/__session-titles') {
      const titles = { admin: path.startsWith('/admin/'), kind: 'titles' };
      return canRead ? localUsageRoute(readTitles, { 'cache-control': 'no-store' }, titles, preflight) : null;
    }

    const endpoint = usageEndpoint(path);
    if (!endpoint && path !== '/usage-viewer' && !consolePages.has(path)) return null;
    const params = new URL(req.url, 'http://localhost').searchParams;
    const headers = endpoint?.admin ? { 'cache-control': 'no-store' } : usageHeaders(req.headers.origin, preflight);
    try {
      const period = getUsagePeriod(params);
      const hourly = endpoint?.kind === 'hourly';
      if (hourly && period !== null && period !== 'today') {
        throw new UsageRangeError(400, 'invalid_request_error', 'Hourly usage supports period=today only.');
      }
      if (!canRead) {
        if (hourly) throw new UsageRangeError(405, 'invalid_request_error', 'Hourly usage supports GET only.');
        parseRelativeDayPeriod(period);
        return null;
      }
      const range = resolveRelativeDayRange(period, config.usageTimezone);
      if (!endpoint) {
        if (preflight) return null;
        if (path === '/usage-viewer') return redirectViewer(params, period);
        const relative = parseRelativeDayPeriod(period);
        return { readResponse: (incoming, headers, signal) => consolePage(incoming, headers, signal, relative) };
      }
      if (!hourly && !range) return null;
      if (endpoint.kind === 'traces' && !endpoint.admin && params.has('export')) {
        return { reply: { status: 404, headers } };
      }
      const read = prepareUsageRead(endpoint, params, range, config);
      return localUsageRoute(read, headers, endpoint, preflight);
    } catch (error) {
      const reply = usageErrorReply(error, headers);
      if (!reply) throw error;
      return { reply };
    }
  };
}
