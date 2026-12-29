import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, resolve } from 'node:path';
import { readImageSample } from './image-sample.mjs';

export async function validateResponses(minimumImages, run) {
  const [rollout, reportPath, baseUrl = 'http://127.0.0.1:4142', model = 'gpt-6.2-astra'] = process.argv.slice(2);
  if (!rollout || !reportPath) {
    process.stderr.write(`Usage: node scripts/${basename(process.argv[1])} rollout.jsonl report.json [proxy-url] [model]\n`);
    process.exitCode = 1;
    return;
  }
  const { images } = await readImageSample(rollout, minimumImages);
  const report = { startedAt: new Date().toISOString(), model, imageCount: images.length, checks: [] };
  await mkdir(dirname(resolve(reportPath)), { recursive: true });
  async function save() {
    const temporary = reportPath + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temporary, JSON.stringify(report, null, 2) + '\n');
      await rename(temporary, reportPath);
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
  }

  async function submit(name, payload, fields) {
    const body = JSON.stringify({ model, store: false, reasoning: { effort: 'low' }, max_output_tokens: 1024, ...payload });
    const record = { name, ...fields, submittedBytes: Buffer.byteLength(body) };
    report.checks.push(record);
    const started = performance.now();
    const response = await fetch(baseUrl + '/responses', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(180000),
    });
    return { response, record, started };
  }

  await save();
  try {
    await run({ images, submit, report, save });
    report.pass = true;
  } catch (error) {
    report.pass = false;
    report.failure = error.message;
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  }
  report.finishedAt = new Date().toISOString();
  await save();
  return report;
}
