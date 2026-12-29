import { isMarkedAsUntransferable } from 'node:worker_threads';

export class BodyTransformError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.name = 'BodyTransformError';
    Object.assign(this, { status, code, details });
  }
}

export const invalidJson = () => new BodyTransformError(400, 'proxy_invalid_json', '请求体不是有效 JSON。');

export function imageParts(item) {
  let parts;
  switch (item?.type) {
    case undefined:
    case 'message':
      parts = item?.content;
      break;
    case 'function_call_output':
    case 'custom_tool_call_output':
      parts = item.output;
      break;
  }
  return Array.isArray(parts) ? parts.filter(part => part?.type === 'input_image') : [];
}

export async function transformImageBody(processor, body, signal) {
  signal.throwIfAborted();
  let payload;
  try { payload = JSON.parse(body.toString('utf8')); }
  catch { throw invalidJson(); }
  const result = await processor.transformPayload(payload, { signal });
  signal.throwIfAborted();
  return {
    body: result.stats.transformed ? Buffer.from(JSON.stringify(result.payload)) : body,
    stats: result.stats,
  };
}

// The caller gives up ownership of full, independently allocated Buffers.
// Slices and pooled/non-transferable buffers get one dedicated copy instead.
export function transferableBody(buffer) {
  if (buffer.buffer instanceof ArrayBuffer && buffer.byteOffset === 0
    && buffer.byteLength === buffer.buffer.byteLength && !isMarkedAsUntransferable(buffer.buffer)) {
    return { bytes: buffer.buffer, copiedBytes: 0 };
  }
  const copy = new Uint8Array(buffer.byteLength);
  copy.set(buffer);
  return { bytes: copy.buffer, copiedBytes: copy.byteLength };
}
