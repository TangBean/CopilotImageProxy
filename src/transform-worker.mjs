import { parentPort, workerData } from 'node:worker_threads';
import { createImageProcessor } from './images.mjs';
import { BodyTransformError, transferableBody, transformImageBody } from './image-body.mjs';

const processor = createImageProcessor(workerData.imageConfig);
const requests = new Map();

parentPort.on('message', (message) => {
  if (message?.type === 'cancel') {
    requests.get(message.id)?.abort();
  } else if (message?.type === 'transform') {
    void transform(message.id, message.bytes);
  }
});

async function transform(id, bytes) {
  const controller = new AbortController();
  requests.set(id, controller);
  try {
    const result = await transformImageBody(processor, Buffer.from(bytes), controller.signal);
    const transfer = transferableBody(result.body);
    parentPort.postMessage({ type: 'result', id, bytes: transfer.bytes,
      stats: { ...result.stats, workerOutputCopiedBytes: transfer.copiedBytes } }, [transfer.bytes]);
  } catch (error) {
    const code = error instanceof BodyTransformError ? error.code : 'proxy_image_worker_failed';
    parentPort.postMessage(controller.signal.aborted
      ? { type: 'cancelled', id }
      : { type: 'error', id, code });
  } finally {
    requests.delete(id);
  }
}
