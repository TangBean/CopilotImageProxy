import { promisify } from 'node:util';
import { zstdDecompress, gunzip, inflate } from 'node:zlib';
import { BodyTransformError } from './image-body.mjs';
import { replaceBodyHeaders } from './http-headers.mjs';

const decompressors = new Map([
  ['zstd', promisify(zstdDecompress)],
  ['gzip', promisify(gunzip)],
  ['deflate', promisify(inflate)],
]);
const imageMarker = Buffer.from('input_image');
const unicodeEscapeMarker = Buffer.from([0x5c, 0x75]);

async function readBody(req, limit, signal) {
  const chunks = [];
  let size = 0;
  try {
    // Keep the socket writable for a local 413 when we stop reading early.
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      signal.throwIfAborted();
      size += chunk.length;
      if (size > limit) {
        req.resume();
        throw new BodyTransformError(413, 'proxy_input_limit_exceeded',
          '入站请求超过本地上限，请调整 maxInputMiB 或减少图片。', { bytes: size, limitBytes: limit });
      }
      chunks.push(chunk);
    }
  } catch (error) {
    if (signal.aborted || error instanceof BodyTransformError) throw error;
    throw new BodyTransformError(400, 'proxy_incomplete_request', '请求上传未完成。');
  }
  return Buffer.concat(chunks, size);
}

async function decodeBody(raw, encoding, limit) {
  if (!encoding || encoding === 'identity') return raw;
  const decode = decompressors.get(encoding);
  if (!decode) throw new BodyTransformError(415, 'proxy_unsupported_content_encoding', '仅支持 identity、zstd、gzip 和 deflate 请求编码。');
  try { return await decode(raw, { maxOutputLength: limit }); }
  catch (error) {
    if (error.code === 'ERR_BUFFER_TOO_LARGE') throw new BodyTransformError(413, 'proxy_input_limit_exceeded',
      '解压后请求超过本地上限，请调整 maxInputMiB 或减少图片。', { limitBytes: limit });
    throw new BodyTransformError(400, 'proxy_invalid_compressed_body', '无法解压请求体。');
  }
}

export async function prepareResponsesBody(req, headers, { config, transformer, metrics, signal }) {
  const inputLimit = Math.floor(config.maxInputMiB * 1048576);
  const raw = await readBody(req, inputLimit, signal);
  metrics.inputBytes = raw.length;
  const decoded = await decodeBody(raw, String(req.headers['content-encoding'] || '').trim().toLowerCase(), inputLimit);
  signal.throwIfAborted();
  metrics.decodedInputBytes = decoded.length;
  // A JSON string can spell input_image literally or with Unicode escapes.
  // Any \\u falls back to parsing; whitespace and nesting do not affect the
  // negative proof. Image-free malformed JSON is validated by upstream.
  metrics.imageFastPath = !decoded.includes(imageMarker) && !decoded.includes(unicodeEscapeMarker);
  let body = decoded;
  if (!metrics.imageFastPath) {
    const transformed = await transformer.transform(decoded, { signal });
    signal.throwIfAborted();
    metrics.images = transformed.stats;
    body = transformed.body;
  }
  metrics.outputBytes = body.length;
  const outputLimit = Math.floor(config.maxOutputMiB * 1048576);
  if (body.length > outputLimit) throw new BodyTransformError(413, 'proxy_payload_budget_exceeded',
    `压缩后完整请求为 ${body.length} 字节，超过本地预算 ${outputLimit} 字节。请提前压缩上下文，或调整 maxEdge、jpegQuality、maxOutputMiB。代理未删图或继续降低画质。`,
    { bytes: body.length, limitBytes: outputLimit });
  replaceBodyHeaders(headers, body.length);
  headers['content-type'] = 'application/json';
  return body;
}
