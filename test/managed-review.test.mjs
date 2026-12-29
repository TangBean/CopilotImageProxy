import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, readFile, writeFile, copyFile, cp, access } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { controlRequest, listenForProject, pipePath, removeStoppedState, stopManagedService } from '../src/control.mjs';
import { buildSupervisor } from '../scripts/build-supervisor.mjs';
import { createUpstreamPackageFixture } from './helpers/upstream-package.mjs';
import { createUsageDb } from './helpers/usage-db.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function copyScript(directory, script) {
  await mkdir(join(directory, 'scripts'), { recursive: true });
  await Promise.all([script, 'service-state.ps1'].map(name =>
    copyFile(join(projectRoot, 'scripts', name), join(directory, 'scripts', name))));
}

test('background start resolves an absolute config before validation from a different working directory', {
  skip: process.platform !== 'win32', timeout: 15000,
}, async (t) => {
  const tempRoot = join(projectRoot, 'test', '.tmp');
  await mkdir(tempRoot, { recursive: true });
  const directory = await mkdtemp(join(tempRoot, 'absolute-config-review-'));
  t.after(async () => {
    const target = resolve(directory);
    assert.ok(target.startsWith(resolve(tempRoot) + '\\'));
    await rm(target, { recursive: true, force: true });
  });
  const configPath = join(directory, '绝对 config.json');
  // Deliberately invalid: start.ps1 must stop in its initial configuration query,
  // before any lifecycle lock, npm operation, supervisor, or service is started.
  await writeFile(configPath, JSON.stringify({ port: -1 }));
  const result = spawnSync('pwsh.exe', [
    '-NoProfile', '-NonInteractive', '-File', join(projectRoot, 'scripts', 'start.ps1'), '-Config', configPath,
  ], { cwd: directory, encoding: 'utf8', windowsHide: true, shell: false, timeout: 10000 });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stderr, /Missing proxy config:/);
  assert.match(result.stderr, /port must be an integer between 1 and 65535/);
});

test('background start reports the launcher exit when service.json disappears before a poll reads it', {
  skip: process.platform !== 'win32', timeout: 15000,
}, async t => {
  const { cwd, env } = await createUpstreamPackageFixture(t);
  await copyScript(cwd, 'start.ps1');
  await cp(join(projectRoot, 'src'), join(cwd, 'src'), { recursive: true });
  await writeFile(join(cwd, 'config.json'), '{}');
  await writeFile(join(cwd, 'src', 'index.mjs'), `
    import { existsSync } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    const deadline = Date.now() + 5000;
    while (!existsSync('.run/polled')) {
      if (Date.now() >= deadline) process.exit(2);
      await delay(20);
    }
    process.exitCode = 37;
  `);

  // A positive existence check can be stale by the time the launcher reads the file.
  const command = String.raw`
    function Test-Path {
      if ($args -like '*service.json' -and $null -ne $startedProcess) { return $true }
      Microsoft.PowerShell.Management\Test-Path @args
    }
    function Start-Sleep {
      Set-Content -LiteralPath .\.run\polled -Value 'done'
      Microsoft.PowerShell.Utility\Start-Sleep @args
    }
    & .\scripts\start.ps1
  `;
  const result = spawnSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    cwd, env, encoding: 'utf8', windowsHide: true, timeout: 10000,
  });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Launcher exited with code 37/);
});

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

async function until(check, description) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(20);
  }
  throw new Error(`Timed out: ${description}`);
}

async function withManagedProxy(f, { env = f.env, extraArgs = [], entry = join(projectRoot, 'src', 'managed.mjs') }, check) {
  const listeners = [net.createServer(), net.createServer()];
  let proxyPort, upstreamPort;
  try {
    await Promise.all(listeners.map(s => once(s.listen(0, '127.0.0.1'), 'listening')));
    [proxyPort, upstreamPort] = listeners.map(s => s.address().port);
  } finally {
    await Promise.all(listeners.filter(s => s.listening).map(s => new Promise(resolve => s.close(resolve))));
  }
  const configPath = join(f.cwd, 'config.json');
  await writeFile(configPath, JSON.stringify({ port: proxyPort, usageTimezone: 'Z' }));
  const managerPath = buildSupervisor();
  const spec = { argv: ['start', '--host', '127.0.0.1', ...extraArgs, '--port', String(upstreamPort)],
    cwd: f.cwd, projectRoot: f.cwd, configPath, explicitConfig: true, managerPath, launcherPid: process.pid, runId: randomUUID() };
  const jobEnv = { ...env, CIP_JOB_PIPE: `cip-managed-${randomUUID()}`, CIP_JOB_TOKEN: randomUUID(), CIP_RUN_SPEC: JSON.stringify(spec) };
  const manager = spawn(managerPath, ['--parent-pid', String(process.pid), '--node', process.execPath, '--entry', entry], {
    cwd: f.cwd, env: jobEnv, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let diagnostics = '';
  manager.stderr.on('data', chunk => { diagnostics += chunk; });
  const exited = once(manager, 'exit');
  try {
    await until(() => {
      if (manager.exitCode !== null) throw new Error(`Fixture startup failed: ${diagnostics}`);
      return diagnostics.includes('"event":"ready"');
    }, 'managed proxy fixture is ready');
    await check(proxyPort);
  } finally {
    if (manager.exitCode === null && manager.signalCode === null) manager.kill('SIGKILL');
    await exited;
  }
}

async function managedFixture(t) {
  const f = await createUpstreamPackageFixture(t);
  await writeFile(f.binPath, `
    const http = require('node:http');
    http.createServer((req, res) => res.end()).listen(Number(process.argv.at(-1)), '127.0.0.1');
  `);
  return f;
}

test('one project owns startup even without state and can restart after a hard exit or torn legacy lock', {
  skip: process.platform !== 'win32', timeout: 20000,
}, async t => {
  const f = await managedFixture(t);
  const runDir = join(f.cwd, '.run');
  await mkdir(runDir);
  await writeFile(join(runDir, 'manager.lock'), '{"proxyPid":');
  await withManagedProxy(f, {}, async port => {
    await rm(join(runDir, 'service.json'));
    await assert.rejects(withManagedProxy(f, {}, () => assert.fail('second manager started')), /already running/);
    assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
  });
  await withManagedProxy(f, {}, async () => {
    const state = JSON.parse(await readFile(join(runDir, 'service.json'), 'utf8'));
    assert.equal(state.status, 'ready');
    await assert.rejects(access(join(runDir, 'manager.lock')), { code: 'ENOENT' });
  });
});

test('stale state cleanup yields to a new manager even before it publishes its own state', {
  skip: process.platform !== 'win32', timeout: 10000,
}, async t => {
  const { cwd } = await createUpstreamPackageFixture(t);
  const statePath = join(cwd, 'service.json');
  const exited = spawnSync(process.execPath, ['--version'], { windowsHide: true });
  assert.equal(exited.status, 0);
  const expected = { runId: randomUUID(), managerPid: exited.pid, ticks: '123' };
  const original = JSON.stringify({
    runId: expected.runId, managerPid: expected.managerPid, managerStartTimeUtcTicks: expected.ticks,
  });
  await writeFile(statePath, original);
  const owner = net.createServer();
  await listenForProject(owner, cwd);
  try {
    await removeStoppedState(statePath, expected);
    assert.equal(await readFile(statePath, 'utf8'), original);
  } finally { await new Promise(resolve => owner.close(resolve)); }
  await removeStoppedState(statePath, { ...expected, runId: randomUUID() });
  assert.equal(await readFile(statePath, 'utf8'), original);
  await removeStoppedState(statePath, expected);
  await assert.rejects(access(statePath), { code: 'ENOENT' });
});

test('stop rejects a replaced identity and does not equate pipe failure with process exit', {
  skip: process.platform !== 'win32', timeout: 12000,
}, async t => {
  const { cwd } = await createUpstreamPackageFixture(t);
  const statePath = join(cwd, 'service.json');
  const state = {
    runId: randomUUID(), managerPid: process.pid, managerStartTimeUtcTicks: '123',
    jobPipe: 'cip-test-' + randomUUID(), appPipe: 'cip-test-' + randomUUID(), controlToken: randomUUID(),
  };
  const calls = [];
  const job = net.createServer(socket => socket.once('data', () => {
    calls.push('ping');
    socket.end(JSON.stringify({ ok: true, pid: state.managerPid, startTimeUtcTicks: '123' }) + '\n');
  }));
  const app = net.createServer(socket => socket.once('data', () => {
    calls.push('stop');
    job.close();
    socket.end('{"ok":true}\n');
  }));
  t.after(() => {
    if (job.listening) job.close();
    if (app.listening) app.close();
  });
  await Promise.all([
    once(job.listen(pipePath(state.jobPipe)), 'listening'),
    once(app.listen(pipePath(state.appPipe)), 'listening'),
    writeFile(statePath, JSON.stringify(state)),
  ]);
  const expected = { runId: state.runId, managerPid: process.pid, ticks: '123' };
  for (const changed of [{ runId: randomUUID() }, { managerPid: 1 }, { ticks: '124' }]) {
    await assert.rejects(stopManagedService(statePath, { ...expected, ...changed }), /service changed/);
  }
  assert.deepEqual(calls, []);
  await assert.rejects(stopManagedService(statePath, expected), /Control channel is unavailable/);
  assert.deepEqual(calls, ['ping', 'stop']);
});

test('managed startup records the exact config bytes used even if the file changes before publication', {
  skip: process.platform !== 'win32', timeout: 15000,
}, async t => {
  const f = await managedFixture(t);
  const entry = join(f.cwd, 'replace-config.mjs');
  await writeFile(entry, `
    import fs from 'node:fs';
    import { resolve } from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    const read = fs.readFileSync;
    fs.readFileSync = (file, ...args) => {
      const data = read(file, ...args);
      if (file === resolve('config.json')) fs.writeFileSync(file, '{}');
      return data;
    };
    syncBuiltinESMExports();
    await import(${JSON.stringify(new URL('../src/managed.mjs', import.meta.url).href)});
  `);
  await withManagedProxy(f, { entry }, async port => {
    const state = JSON.parse(await readFile(join(f.cwd, '.run', 'service.json'), 'utf8'));
    const original = JSON.stringify({ port, usageTimezone: 'Z' });
    assert.equal(await readFile(join(f.cwd, 'config.json'), 'utf8'), '{}');
    assert.equal(state.configSha256, createHash('sha256').update(original).digest('hex').toUpperCase());
    assert.equal((await fetch(state.healthUrl)).status, 200);
  });
});

test('managed startup publishes ready after a reader releases the starting state', {
  skip: process.platform !== 'win32', timeout: 15000,
}, async t => {
  const f = await managedFixture(t);
  const entry = join(f.cwd, 'hold-state.mjs');
  await writeFile(entry, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.renameSync;
    let held = false;
    fs.renameSync = (from, to) => {
      if (held || !to.endsWith('service.json') || !fs.existsSync(to)) return rename(from, to);
      held = true;
      const reader = fs.openSync(to, 'r');
      try {
        rename(from, to);
      } catch (error) {
        fs.writeFileSync('rename-error', error.code);
        throw error;
      } finally {
        fs.closeSync(reader);
      }
    };
    syncBuiltinESMExports();
    await import(${JSON.stringify(new URL('../src/managed.mjs', import.meta.url).href)});
  `);
  await withManagedProxy(f, { entry }, async () => {
    assert.equal(await readFile(join(f.cwd, 'rename-error'), 'utf8'), 'EPERM');
    const state = JSON.parse(await readFile(join(f.cwd, '.run', 'service.json'), 'utf8'));
    assert.equal(state.status, 'ready');
    assert.equal(state.launcherPid, process.pid);
  });
});

test('managed usage HTTP requests read the database in the child CLI home', {
  skip: process.platform !== 'win32', timeout: 20000,
}, async t => {
  const f = await createUpstreamPackageFixture(t);
  const day = 86400000;
  const midnight = Math.floor(Date.now() / day) * day;
  async function home(model) {
    const rows = [midnight - day, midnight].map(created_at_ms => ({
      created_at_ms, model, input_tokens: 10, output_tokens: 20,
      request_id: String(created_at_ms), first_token_ms: 500, duration_ms: 1500, request_outcome: 'completed',
    }));
    const db = await createUsageDb(t, rows);
    return dirname(db.path);
  }
  const [inheritedHome, cliHome] = await Promise.all([home('inherited-model'), home('cli-model')]);
  await writeFile(f.binPath, `
    const http = require('node:http');
    const range = { start_ms: ${midnight}, end_ms: ${midnight + day} };
    http.createServer((req, res) => {
      if (req.url === '/token-usage/events?period=today&page_size=1') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ period: 'today', range, items: [] }));
      } else {
        res.writeHead(404);
        res.end();
      }
    }).listen(Number(process.argv.at(-1)), '127.0.0.1');
  `);
  const env = { ...f.env, USERPROFILE: f.root, HOME: f.root, COPILOT_API_HOME: inheritedHome };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'COPILOT_API_SQLITE_DB_PATH') delete env[key];
  }
  const extraArgs = ['--api-home', relative(f.cwd, cliHome)];
  await withManagedProxy(f, { env, extraArgs }, async proxyPort => {
    const read = async route => {
      const response = await fetch(`http://127.0.0.1:${proxyPort}${route}`);
      assert.equal(response.status, 200);
      return response.json();
    };
    const [daily, hourly] = await Promise.all([read('/token-usage?period=-1d'), read('/token-usage/hourly?period=today')]);
    assert.deepEqual(daily.byModel.map(row => row.model), ['cli-model']);
    assert.deepEqual(hourly.hours[0].byModel, [{ model: 'cli-model', output_tokens_per_second: 20 }]);
  });
});

test('background stop tolerates removal of service.json during shutdown', {
  skip: process.platform !== 'win32', timeout: 10000,
}, async t => {
  const { cwd, env } = await createUpstreamPackageFixture(t);
  await mkdir(join(cwd, '.run'));
  await copyScript(cwd, 'stop.ps1');
  const command = String.raw`
    function Test-Path {
      if ($args -like '*service.json') { return $true }
      Microsoft.PowerShell.Management\Test-Path @args
    }
    & .\scripts\stop.ps1
  `;
  const result = spawnSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    cwd, env, encoding: 'utf8', windowsHide: true, timeout: 8000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No managed service is recorded/);
});

test('stop script safely reclaims its verified JobHost when control authentication fails', {
  skip: process.platform !== 'win32', timeout: 20000,
}, async (t) => {
  for (const versioned of [false, true]) {
    await t.test(versioned ? 'hashed executable' : 'legacy executable', async t => {
      const tempRoot = join(projectRoot, 'test', '.tmp');
      await mkdir(tempRoot, { recursive: true });
      const directory = await mkdtemp(join(tempRoot, 'stop-fallback-review-'));
      await Promise.all(['src', 'bin', '.run'].map(child => mkdir(join(directory, child))));
      const binary = buildSupervisor();
      const managerPath = join(directory, 'bin', versioned ? basename(binary) : 'JobHost.exe');
      const entryPath = join(directory, 'src', 'fixture.mjs');
      await Promise.all([
        copyFile(binary, managerPath),
        copyScript(directory, 'stop.ps1'),
        copyFile(join(projectRoot, 'src', 'control.mjs'), join(directory, 'src', 'control.mjs')),
        writeFile(entryPath, `
    import { spawn } from 'node:child_process';
    const role = process.argv[2] || 'root';
    process.stdout.write(JSON.stringify({ role, pid: process.pid }) + '\\n');
    if (role === 'root') spawn(process.execPath, [process.argv[1], 'child'], { stdio: 'inherit', shell: false });
    setInterval(() => {}, 1000);
    `),
      ]);
      const pipe = `cip-review-${randomUUID()}`;
      const actualToken = randomUUID();
      const manager = spawn(managerPath, ['--parent-pid', String(process.pid), '--node', process.execPath, '--entry', entryPath], {
        cwd: directory, stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true,
        env: { ...process.env, CIP_JOB_PIPE: pipe, CIP_JOB_TOKEN: actualToken },
      });
      let remainder = '';
      const descendants = [];
      manager.stdout.on('data', (chunk) => {
        remainder += chunk;
        const lines = remainder.split('\n'); remainder = lines.pop();
        for (const line of lines) descendants.push(JSON.parse(line));
      });
      manager.stderr.resume();
      const exited = once(manager, 'exit');
      t.after(async () => {
        if (manager.exitCode === null && manager.signalCode === null) manager.kill('SIGKILL');
        await exited;
        await until(() => descendants.every((child) => !alive(child.pid)), 'fixture descendants exit');
        const target = resolve(directory);
        assert.ok(target.startsWith(resolve(tempRoot) + '\\'));
        await rm(target, { recursive: true, force: true });
      });
      await until(() => descendants.length === 2, 'fixture parent and child start');
      const ping = await controlRequest(pipe, 'ping', actualToken);
      assert.equal(ping.ok, true);
      const statePath = join(directory, '.run', 'service.json');
      await writeFile(statePath, JSON.stringify({
        managerPath, managerPid: manager.pid, managerStartTimeUtcTicks: ping.startTimeUtcTicks,
        runId: randomUUID(), jobPipe: pipe, appPipe: `${pipe}-unused`, controlToken: 'intentionally-invalid-fixture-token',
      }));
      const result = spawnSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-File', join(directory, 'scripts', 'stop.ps1')], {
        cwd: directory, encoding: 'utf8', windowsHide: true, shell: false, timeout: 15000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, /recorded process identity does not match/);
      await exited;
      await until(() => descendants.every((child) => !alive(child.pid)), 'fallback terminates the complete fixture Job');
      await assert.rejects(access(statePath), { code: 'ENOENT' });
    });
  }
});
