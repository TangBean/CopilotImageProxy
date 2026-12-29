import { parentPort } from 'node:worker_threads';
import { executeUsageQuery } from './usage-sqlite.mjs';
import { UsageRangeError } from './usage-response.mjs';

parentPort.on('message', async ({ path, query }) => {
  try {
    parentPort.postMessage({ result: await executeUsageQuery(path, query) });
  } catch (error) {
    if (!(error instanceof UsageRangeError)) throw error;
    parentPort.postMessage({ error: { status: error.status, type: error.type, message: error.message } });
  }
});
