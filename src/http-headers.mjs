const hopHeaders = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'proxy-connection']);

export function headersWithoutHopByHop(headers) {
  const excluded = new Set(hopHeaders);
  for (const name of String(headers.connection || '').split(',')) excluded.add(name.trim().toLowerCase());
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !excluded.has(name.toLowerCase())));
}

export function replaceBodyHeaders(headers, length) {
  for (const name of ['content-encoding', 'content-md5', 'digest', 'content-digest', 'repr-digest']) {
    delete headers[name];
  }
  headers['content-length'] = String(length);
}

export function identityContentType(headers) {
  const encoding = headers['content-encoding']?.trim().toLowerCase();
  if (encoding && encoding !== 'identity') return null;
  return headers['content-type']?.split(';')[0].trim().toLowerCase() ?? null;
}
