import { readFile } from 'node:fs/promises';
import { parse } from 'parse5';

export const consolePages = new Set(['/console', '/console/', '/console/index.html', '/console/usage', '/console/usage/']);
const clientPath = '/__cip/usage-viewer-client.mjs';
const assets = new Map([
  [clientPath, new URL('./usage-viewer-client.mjs', import.meta.url)],
  ['/__cip/usage-trends.mjs', new URL('./usage-trends.mjs', import.meta.url)],
]);

export function consoleAsset(path) {
  const file = assets.get(path);
  if (!file) return null;
  const headers = { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' };
  return { reply: readFile(file).then(body => ({ status: 200, headers, body }), () => ({ status: 404, headers })) };
}

// The native page normalizes an unknown period to Today before a slow module
// can read the location. Carry just the validated relative day across that race.
function addExtension(bytes, relative) {
  try {
    const document = parse(bytes.toString('latin1'), { sourceCodeLocationInfo: true });
    const html = document.childNodes.find(node => node.tagName === 'html');
    const head = html?.childNodes.find(node => node.tagName === 'head');
    const offset = head?.sourceCodeLocation?.startTag?.endOffset;
    if (offset && !bytes.includes(clientPath)) {
      const src = relative ? clientPath + '?period=' + encodeURIComponent(relative) : clientPath;
      const script = Buffer.from(`\n    <script type="module" async src="${src}"></script>`);
      return Buffer.concat([bytes.subarray(0, offset), script, bytes.subarray(offset)]);
    }
  } catch { /* Serve the original document if its markup cannot be parsed. */ }
  return bytes;
}

export async function consolePage(incoming, headers, signal, relative) {
  const type = headers['content-type']?.split(';')[0].trim().toLowerCase();
  const encoding = headers['content-encoding']?.toLowerCase().trim();
  if (incoming.statusCode !== 200 || type !== 'text/html' || (encoding && encoding !== 'identity')) return null;
  const chunks = [];
  for await (const chunk of incoming) chunks.push(chunk);
  signal.throwIfAborted();
  const original = Buffer.concat(chunks);
  const body = addExtension(original, relative);
  if (body !== original) {
    for (const header of ['content-encoding', 'content-md5', 'digest', 'content-digest', 'repr-digest', 'etag', 'last-modified']) {
      delete headers[header];
    }
    headers['cache-control'] = 'no-store';
    headers['content-length'] = String(body.length);
  }
  return { status: 200, headers, body };
}
