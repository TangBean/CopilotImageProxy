import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { DEFAULT_CONFIG } from './config.mjs';
import { imageParts } from './image-body.mjs';
import { createImageCache } from './image-cache.mjs';

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const RASTER_FORMATS = new Set(['jpeg', 'png', 'webp', 'gif', 'avif', 'heif', 'tiff']);

function abortError() {
  const error = new Error('Image processing aborted');
  error.name = 'AbortError';
  return error;
}

function parseImageUrl(url) {
  if (typeof url !== 'string' || !/^data:/i.test(url)) return { reason: 'nonDataUrl' };
  const comma = url.indexOf(',');
  if (comma < 0) return { reason: 'invalidDataUrl' };
  const header = url.slice(5, comma).split(';');
  if (!/^image\/[a-z0-9.+-]+$/i.test(header[0]) || header.at(-1)?.toLowerCase() !== 'base64') {
    return { reason: 'invalidDataUrl' };
  }
  let encoded = url.slice(comma + 1);
  if (/\s/.test(encoded)) encoded = encoded.replace(/\s/g, '');
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  const bodyLength = encoded.length - padding;
  if (
    bodyLength === 0
    || /[^a-z0-9+/]/i.test(encoded.slice(0, bodyLength))
    || bodyLength % 4 === 1
    || (padding > 0 && (encoded.length % 4 !== 0 || padding !== (4 - bodyLength % 4) % 4))
  ) return { reason: 'invalidDataUrl' };
  return { encoded };
}

// libvips does not expose APNG frames on every build. Check the container before
// decoding so an unsupported animated PNG cannot silently become its first frame.
function hasAnimationMarker(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    let offset = 8;
    while (offset + 12 <= bytes.length) {
      const length = bytes.readUInt32BE(offset);
      const end = offset + 12 + length;
      if (end > bytes.length) break;
      const type = bytes.toString('ascii', offset + 4, offset + 8);
      if (type === 'acTL') return true;
      if (type === 'IEND') break;
      offset = end;
    }
  }
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    let offset = 12;
    while (offset + 8 <= bytes.length) {
      const type = bytes.toString('ascii', offset, offset + 4);
      const length = bytes.readUInt32LE(offset + 4);
      const end = offset + 8 + length;
      if (end > bytes.length) break;
      if (type === 'ANIM' || (type === 'VP8X' && length > 0 && (bytes[offset + 8] & 2) !== 0)) return true;
      offset = end + (length % 2);
    }
  }
  return false;
}

function classifyDecodeError(error) {
  return /unsupported image format|no (?:decoding|loading) plugin|unsupported compression/i.test(error?.message ?? '')
    ? 'unsupportedFormat'
    : 'invalidImage';
}

function newStats() {
  return {
    imageCount: 0,
    base64ImageCount: 0,
    inputBytes: 0,
    outputBytes: 0,
    transformed: 0,
    retained: 0,
    cacheHits: 0,
    cacheMisses: 0,
    cacheEvictions: 0,
    wireCacheHits: 0,
    contentCacheHits: 0,
    base64Decodes: 0,
    base64Encodes: 0,
    imageEncodeOperations: 0,
    skipped: {
      nonDataUrl: 0,
      invalidDataUrl: 0,
      invalidImage: 0,
      unsupportedFormat: 0,
      animated: 0,
      notSmaller: 0,
    },
  };
}

/** Transform only Responses image parts, without reading or writing image files. */
export function createImageProcessor(config = {}) {
  const maxEdge = config.maxEdge ?? DEFAULT_CONFIG.maxEdge;
  const jpegQuality = config.jpegQuality ?? DEFAULT_CONFIG.jpegQuality;
  const cacheMiB = config.cacheMiB ?? DEFAULT_CONFIG.cacheMiB;
  const imageConcurrency = config.imageConcurrency ?? DEFAULT_CONFIG.imageConcurrency;
  if (!Number.isInteger(maxEdge) || maxEdge < 1) throw new TypeError('maxEdge must be a positive integer');
  if (!Number.isInteger(jpegQuality) || jpegQuality < 1 || jpegQuality > 100) throw new TypeError('jpegQuality must be between 1 and 100');
  if (!Number.isFinite(cacheMiB) || cacheMiB < 0) throw new TypeError('cacheMiB must be non-negative');
  if (!Number.isInteger(imageConcurrency) || imageConcurrency < 1) throw new TypeError('imageConcurrency must be a positive integer');

  const cache = createImageCache(Math.floor(cacheMiB * 1024 * 1024));
  const inflight = new Map();
  const contentInflight = new Map();
  const queue = new Set();
  let active = 0;
  let peakActive = 0;
  let closed = false;

  async function optimize(bytes, consumers, stats) {
    const retained = (reason) => ({ inputBytes: bytes.length, outputBytes: bytes.length, transformed: false, reason });
    const checkDemand = () => {
      if (!consumers.size) throw abortError();
    };
    checkDemand();
    if (hasAnimationMarker(bytes)) return retained('animated');
    try {
      const metadata = await sharp(bytes, { failOn: 'error' }).metadata();
      checkDemand();
      if ((metadata.pages ?? 1) > 1) return retained('animated');
      if (!RASTER_FORMATS.has(metadata.format)) return retained('unsupportedFormat');
      let transparent = false;
      if (metadata.hasAlpha) {
        transparent = !(await sharp(bytes, { failOn: 'error' }).stats()).isOpaque;
        checkDemand();
      }

      let pipeline = sharp(bytes, { failOn: 'error' })
        .rotate()
        .toColourspace('srgb')
        .resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true });
      const mime = transparent ? 'image/png' : 'image/jpeg';
      pipeline = transparent
        ? pipeline.png({ compressionLevel: 9, adaptiveFiltering: true, palette: false })
        : pipeline.removeAlpha().jpeg({ quality: jpegQuality });
      stats.imageEncodeOperations += 1;
      const output = await pipeline.toBuffer();
      checkDemand();
      const fits = metadata.width <= maxEdge && metadata.height <= maxEdge;
      const needsNormalization = (metadata.orientation !== undefined && metadata.orientation !== 1)
        || metadata.hasProfile === true
        || metadata.space !== 'srgb';
      if (fits && !needsNormalization && output.length >= bytes.length) return retained('notSmaller');
      const dataUrl = `data:${mime};base64,${output.toString('base64')}`;
      stats.base64Encodes += 1;
      return { inputBytes: bytes.length, outputBytes: output.length, transformed: true, dataUrl };
    } catch (error) {
      if (!consumers.size) throw abortError();
      return retained(classifyDecodeError(error));
    }
  }

  function releaseContent(entry) {
    const job = entry.contentJob;
    if (!job) return;
    entry.contentJob = undefined;
    job.consumers.delete(entry);
    if (!job.consumers.size) contentInflight.delete(job.key);
  }

  function abandon(entry, error) {
    inflight.delete(entry.key);
    queue.delete(entry);
    entry.url = undefined;
    releaseContent(entry);
    entry.reject(error);
  }

  async function runEntry(entry) {
    const { stats, key } = entry;
    const parsed = parseImageUrl(entry.url);
    entry.url = undefined;
    if (!parsed.encoded) {
      const value = { transformed: false, reason: parsed.reason };
      stats.cacheEvictions += cache.put('invalid:' + key, value, key);
      return value;
    }

    // Only a running entry decodes its data URL. Queued work retains no pixels.
    let bytes = Buffer.from(parsed.encoded, 'base64');
    parsed.encoded = undefined;
    stats.base64Decodes++;
    const contentKey = createHash('sha256').update(bytes).digest('hex');
    let value = cache.byContent(contentKey);
    if (value || contentInflight.has(contentKey)) {
      stats.cacheHits++;
      stats.contentCacheHits++;
    }
    if (!value) {
      let job = contentInflight.get(contentKey);
      if (!job) {
        stats.cacheMisses++;
        const consumers = new Set([entry]);
        job = { key: contentKey, consumers, promise: optimize(bytes, consumers, stats) };
        contentInflight.set(contentKey, job);
      } else job.consumers.add(entry);
      entry.contentJob = job;
      bytes = undefined;
      try {
        value = await job.promise;
        if (!entry.contentJob) throw abortError();
      } finally {
        releaseContent(entry);
      }
    }
    stats.cacheEvictions += cache.put(contentKey, value, key);
    return value;
  }

  function drain() {
    for (const entry of queue) {
      if (active >= imageConcurrency) break;
      queue.delete(entry);
      active++;
      peakActive = Math.max(peakActive, active);
      runEntry(entry).then(entry.resolve, entry.reject).finally(() => {
        if (inflight.get(entry.key) === entry) inflight.delete(entry.key);
        active--;
        drain();
      });
    }
  }

  function collectImages(parts, stats) {
    const groups = new Map();
    const waiting = [];
    for (const part of parts) {
      const url = part.image_url;
      if (typeof url !== 'string' || !/^data:/i.test(url)) {
        stats.skipped.nonDataUrl++;
        continue;
      }
      // Touch the LRU in payload order, but wait only once per distinct URL.
      const group = groups.get(url);
      const key = group?.key ?? createHash('sha256').update(url).digest('hex');
      const cached = cache.byWire(key);
      let entry = inflight.get(key);
      if (cached || entry) {
        stats.cacheHits++;
        stats.wireCacheHits++;
      }
      if (group) {
        group.parts.push(part);
        continue;
      }
      if (!cached) {
        if (!entry) {
          entry = { key, url, stats, waiters: 0, ...Promise.withResolvers() };
          inflight.set(key, entry);
          queue.add(entry);
        }
        entry.waiters++;
        waiting.push(entry);
      }
      groups.set(url, { key, parts: [part], result: cached ?? entry.promise });
    }
    return { groups: [...groups.values()], waiting };
  }

  function applyImage(parts, value, stats) {
    const count = parts.length;
    if (value.inputBytes === undefined) {
      stats.skipped[value.reason] += count;
      return;
    }
    stats.base64ImageCount += count;
    stats.inputBytes += value.inputBytes * count;
    stats.outputBytes += value.outputBytes * count;
    if (value.transformed) {
      stats.transformed += count;
      for (const part of parts) part.image_url = value.dataUrl;
    } else {
      stats.retained += count;
      stats.skipped[value.reason] += count;
    }
  }

  return {
    async transformPayload(payload, { signal } = {}) {
      if (closed) throw new Error('Image processor is closed');
      if (signal?.aborted) throw abortError();
      const stats = newStats();
      const parts = Array.isArray(payload?.input) ? payload.input.flatMap(imageParts) : [];
      stats.imageCount = parts.length;
      const { groups, waiting } = collectImages(parts, stats);
      const work = Promise.all(groups.map(group => group.result));
      const cancelled = Promise.withResolvers();
      function cancel() {
        for (const entry of waiting) {
          entry.waiters--;
          if (!entry.waiters && inflight.get(entry.key) === entry) abandon(entry, abortError());
        }
        cancelled.reject(abortError());
      }
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        drain();
        const values = await (signal ? Promise.race([work, cancelled.promise]) : work);
        if (signal?.aborted) throw abortError();
        // Commit only after every image succeeds, including shared and cached images.
        groups.forEach((group, index) => applyImage(group.parts, values[index], stats));
        Object.assign(stats, cache.stats(), { maxConcurrentTransforms: peakActive });
        return { payload, stats };
      } finally {
        signal?.removeEventListener('abort', cancel);
      }
    },
    close() {
      closed = true;
      for (const entry of inflight.values()) abandon(entry, new Error('Image processor is closed'));
      cache.clear();
    },
  };
}
