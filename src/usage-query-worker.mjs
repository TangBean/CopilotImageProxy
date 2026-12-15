import { parentPort } from 'node:worker_threads';
import { executeCreditQuery } from './usage-credits.mjs';
import { executeUsageQuery, UsageRangeError } from './usage-range.mjs';

parentPort.on('message', async ({ path, ...query }) => {
  try {
    const execute = query.pathname === '/token-usage/credits' ? executeCreditQuery : executeUsageQuery;
    parentPort.postMessage({ result: await execute(path, query) });
  } catch (error) {
    if (!(error instanceof UsageRangeError)) throw error;
    parentPort.postMessage({ error: { status: error.status, type: error.type, message: error.message } });
  }
});
