import { readFile } from 'node:fs/promises';
import { parse } from 'parse5';
import { identityContentType, replaceBodyHeaders } from './http-headers.mjs';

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

function hasExtension(node) {
  if (node.tagName === 'script') {
    const src = node.attrs.find(attr => attr.name === 'src')?.value;
    return src?.split(/[?#]/, 1)[0] === clientPath;
  }
  return node.childNodes?.some(hasExtension) ?? false;
}

// The native page normalizes an unknown period to Today before a slow module
// can read the location. Carry just the validated relative day across that race.
function addExtension(bytes, relative) {
  try {
    const document = parse(bytes.toString('latin1'), { sourceCodeLocationInfo: true });
    const html = document.childNodes.find(node => node.tagName === 'html');
    const head = html?.childNodes.find(node => node.tagName === 'head');
    const offset = head?.sourceCodeLocation?.startTag?.endOffset;
    if (offset && !hasExtension(html)) {
      const src = relative ? clientPath + '?period=' + encodeURIComponent(relative) : clientPath;
      const script = Buffer.from(`\n    <script type="module" async src="${src}"></script>`);
      return Buffer.concat([bytes.subarray(0, offset), script, bytes.subarray(offset)]);
    }
  } catch { /* Serve the original document if its markup cannot be parsed. */ }
  return bytes;
}

export async function consolePage(incoming, headers, signal, relative) {
  if (incoming.statusCode !== 200 || identityContentType(headers) !== 'text/html') return null;
  const chunks = [];
  for await (const chunk of incoming) chunks.push(chunk);
  signal.throwIfAborted();
  const original = Buffer.concat(chunks);
  const body = addExtension(original, relative);
  if (body !== original) {
    replaceBodyHeaders(headers, body.length);
    delete headers.etag;
    delete headers['last-modified'];
    headers['cache-control'] = 'no-store';
  }
  return { status: 200, headers, body };
}
