import { Worker } from 'node:worker_threads';
import { DEFAULT_CONFIG } from './config.mjs';
import { BodyTransformError, invalidJson, transferableBody, transformImageBody } from './image-body.mjs';

const failed = () => new BodyTransformError(500, 'proxy_image_worker_failed', '图片转换工作线程失败，请重试当前请求。');
const closedError = () => new BodyTransformError(503, 'proxy_image_worker_closed', '图片转换服务已关闭。');
const abortError = () => Object.assign(new Error('Image body processing aborted'), { name: 'AbortError' });

export function createBodyTransformer({ config = {}, useWorker = true,
  workerUrl = new URL('./transform-worker.mjs', import.meta.url) } = {}) {
  const limitBytes = Math.floor((config.maxImageQueueMiB ?? DEFAULT_CONFIG.maxImageQueueMiB) * 1048576);
  const imageConfig = Object.fromEntries(['maxEdge', 'jpegQuality', 'cacheMiB', 'imageConcurrency']
    .filter((key) => config[key] !== undefined).map((key) => [key, config[key]]));
  const pending = new Map();
  let worker;
  let inlineProcessor;
  let nextId = 1;
  let queuedInputBytes = 0;
  let closed = false;

  function finish(id, error, value) {
    const task = pending.get(id);
    if (!task) return;
    pending.delete(id);
    queuedInputBytes -= task.inputBytes;
    if (pending.size === 0) worker?.unref();
    task.signal?.removeEventListener('abort', task.onAbort);
    if (error) task.reject(error);
    else task.resolve(value);
  }

  function failAll(error) {
    for (const [id, task] of pending) {
      task.controller?.abort();
      finish(id, error);
    }
  }

  function getWorker() {
    if (worker) return worker;
    const current = new Worker(workerUrl, { workerData: { imageConfig }, execArgv: [], stdout: true, stderr: true });
    worker = current;
    current.unref();
    current.stdout.resume();
    current.stderr.resume();
    const workerFailed = () => {
      if (worker !== current) return;
      worker = undefined;
      failAll(failed());
      void current.terminate().catch(() => {});
    };
    current.on('error', workerFailed);
    current.on('exit', workerFailed);
    current.on('message', (message) => {
      if (worker !== current || !message || typeof message.id !== 'number') return;
      const task = pending.get(message.id);
      if (!task) return;
      if (message.type === 'result' && message.bytes instanceof ArrayBuffer) {
        finish(message.id, undefined, { body: Buffer.from(message.bytes), stats: {
          ...message.stats, workerInputCopiedBytes: task.copiedBytes,
        } });
      } else if (message.type === 'cancelled') {
        finish(message.id, abortError());
      } else if (message.type === 'error') {
        // Only our finite internal error codes cross the trust boundary. Do not
        // forward a worker exception message or stack, which may quote JSON.
        finish(message.id, message.code === 'proxy_invalid_json' ? invalidJson() : failed());
      } else {
        workerFailed();
      }
    });
    return current;
  }

  async function inlineTransform(task, body) {
    try {
      if (!inlineProcessor) {
        const { createImageProcessor } = await import('./images.mjs');
        if (closed) return;
        inlineProcessor ??= createImageProcessor(imageConfig);
      }
      const result = await transformImageBody(inlineProcessor, body, task.controller.signal);
      finish(task.id, undefined, {
        body: result.body,
        stats: { ...result.stats, workerInputCopiedBytes: 0, workerOutputCopiedBytes: 0 },
      });
    } catch (error) {
      finish(task.id, error instanceof BodyTransformError ? error : failed());
    }
  }

  return {
    async transform(body, { signal } = {}) {
      if (closed) throw closedError();
      if (signal?.aborted) throw abortError();
      if (queuedInputBytes + body.byteLength > limitBytes) {
        throw new BodyTransformError(503, 'proxy_image_queue_full', '图片转换队列已满，请稍后重试。', {
          queuedInputBytes, requestBytes: body.byteLength, limitBytes,
        });
      }
      const id = nextId++;
      const { promise, resolve, reject } = Promise.withResolvers();
      const task = {
        id, inputBytes: body.byteLength, signal, resolve, reject,
        controller: useWorker ? undefined : new AbortController(),
        onAbort() {
          // The caller can leave before the worker acknowledges cancellation.
          // Only finish() releases the bytes still owned by that work.
          reject(abortError());
          if (task.controller) task.controller.abort();
          else {
            try { worker.postMessage({ type: 'cancel', id }); }
            catch { finish(id, failed()); }
          }
        },
      };
      pending.set(id, task);
      queuedInputBytes += task.inputBytes;
      signal?.addEventListener('abort', task.onAbort, { once: true });
      if (useWorker) {
        try {
          const current = getWorker();
          const transfer = transferableBody(body);
          task.copiedBytes = transfer.copiedBytes;
          current.ref();
          current.postMessage({ type: 'transform', id, bytes: transfer.bytes }, [transfer.bytes]);
        } catch { finish(id, failed()); }
      } else {
        void inlineTransform(task, body);
      }
      return promise;
    },
    getState() {
      return { queuedInputBytes, pendingRequests: pending.size, workerThreadId: worker?.threadId ?? null, closed };
    },
    async close() {
      if (closed) return;
      closed = true;
      failAll(closedError());
      inlineProcessor?.close();
      const current = worker;
      worker = undefined;
      if (current) await current.terminate();
    },
  };
}
