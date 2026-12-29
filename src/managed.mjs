import { renameSync } from 'node:fs';
import { readFile, writeFile, mkdir, unlink, lstat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import net from 'node:net';
import http from 'node:http';
import { classifyCopilotArgs, parseApiHomeOption, prependPath, resolveLatestPackage } from './upstream.mjs';
import { resolveUsageDatabasePath } from './usage-db-path.mjs';
import { controlRequest, listenForProject, processAlive } from './control.mjs';
import { VERSION } from './version.mjs';
import { loadLaunchContext } from './launch-context.mjs';
import { createLogger } from './logging.mjs';

const spec = JSON.parse(process.env.CIP_RUN_SPEC || 'null');
const jobPipe = process.env.CIP_JOB_PIPE;
const token = process.env.CIP_JOB_TOKEN;
const managerPid = Number(process.env.CIP_JOB_HOST_PID);
for (const name of ['CIP_RUN_SPEC', 'CIP_JOB_PIPE', 'CIP_JOB_TOKEN', 'CIP_JOB_HOST_PID']) delete process.env[name];
if (!spec || !jobPipe || !token || !Number.isInteger(managerPid) || managerPid < 1) {
  process.stderr.write('The managed entry must be started by the native supervisor.\n'); process.exit(1);
}
let log = createLogger();
const mode = classifyCopilotArgs(spec.argv);
let server, appControl, statePath, state;
let stateWrite;
let stopping = false;
const aborter = new AbortController();

async function releaseState() {
  if (stateWrite) await stateWrite.catch(() => {});
  if (!statePath) return;
  try {
    const current = JSON.parse(await readFile(statePath, 'utf8'));
    if (current.runId === spec.runId) await unlink(statePath);
  } catch { /* The external stop script can also remove the state. */ }
}

async function shutdown(code = 0) {
  if (stopping) return; stopping = true;
  aborter.abort();
  if (mode.managed) log({ event: 'stopping' });
  if (server) {
    await Promise.race([new Promise((r) => server.close(r)), delay(3000)]);
    server.closeAllConnections();
  }
  await releaseState();
  if (appControl?.listening) appControl.close();
  process.exit(code); // JobHost observes this exit and terminates the owned descendants.
}

function canBind(host, port) {
  return new Promise((accept, reject) => {
    const probe = net.createServer();
    probe.once('error', () => reject(new Error(`Port ${port} is occupied or unavailable; no existing process was stopped.`)));
    probe.listen({ host, port, exclusive: true }, () => probe.close(accept));
  });
}

async function takeLock(runDir) {
  await mkdir(runDir, { recursive: true });
  if ((await lstat(runDir)).isSymbolicLink()) throw new Error('Refusing a redirected .run directory.');

  // The project control pipe is exclusive for the manager's entire lifetime.
  // Windows releases its name even if the process dies before publishing state.
  appControl = createControlServer();
  let appPipe;
  try { appPipe = await listenForProject(appControl, runDir); }
  catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    throw new Error('Another managed proxy is already running. Stop it before restarting.');
  }

  statePath = join(runDir, 'service.json');
  let previous;
  try { previous = JSON.parse(await readFile(statePath, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (previous?.jobPipe && previous.controlToken) {
    let alive = false;
    try { alive = (await controlRequest(previous.jobPipe, 'ping', previous.controlToken)).ok; } catch {}
    if (alive) throw new Error('Another managed proxy is already running. Stop it before restarting.');
  } else if (previous?.pid && processAlive(previous.pid)) {
    throw new Error('A previous service instance is still running.');
  }

  // An older manager may still be starting with the file-based lock.
  const legacyPath = join(runDir, 'manager.lock');
  try {
    const legacy = JSON.parse(await readFile(legacyPath, 'utf8'));
    if (legacy?.proxyPid && processAlive(legacy.proxyPid)) throw new Error('Another proxy manager is running or its PID was reused.');
  } catch (error) {
    if (error.code === 'ENOENT') return appPipe;
    if (!(error instanceof SyntaxError)) throw error;
  }
  await unlink(legacyPath);
  return appPipe;
}

function upstreamProbe(url, signal) {
  return new Promise((resolveProbe) => {
    const req = http.get(url, { signal, timeout: 1000 }, (res) => { res.resume(); resolveProbe(true); });
    req.once('timeout', () => { req.destroy(); resolveProbe(false); });
    req.once('error', () => resolveProbe(false));
  });
}

async function waitForUpstream(binding, config) {
  const deadline = Date.now() + config.upstreamStartupTimeoutMs;
  const bareHost = binding.connectHost.replace(/^\[|\]$/g, '');
  const hostname = bareHost.includes(':') ? `[${bareHost}]` : bareHost;
  const url = `http://${hostname}:${binding.port}`;
  while (Date.now() < deadline) {
    aborter.signal.throwIfAborted();
    const ownership = await controlRequest(jobPipe, 'owns-port', token, binding.port);
    if (ownership.owned && await upstreamProbe(url, aborter.signal)) return url;
    await delay(250, undefined, { signal: aborter.signal });
  }
  throw new Error('copilot-api did not become ready before upstreamStartupTimeoutMs.');
}

function createControlServer() {
  return net.createServer((socket) => {
    let data = ''; let handled = false; socket.setTimeout(2000, () => socket.destroy());
    socket.on('data', (chunk) => {
      if (handled) return;
      data += chunk.toString('utf8'); if (data.length > 1024) return socket.destroy();
      if (!data.includes('\n')) return;
      handled = true;
      const [command, supplied] = data.trim().split(' ');
      const actual = Buffer.from(supplied || ''); const expected = Buffer.from(token);
      const valid = actual.length === expected.length && timingSafeEqual(actual, expected);
      socket.end(JSON.stringify({ ok: valid && command === 'stop' }) + '\n');
      if (valid && command === 'stop') setImmediate(() => shutdown(0));
    });
    socket.on('error', () => {});
  });
}

async function publishState(temporary) {
  const { signal } = aborter;
  await writeFile(temporary, JSON.stringify(state, null, 2) + '\n', { signal });
  for (let attempt = 1; ; attempt++) {
    // Keep the cancellation check and publication in the same turn.
    signal.throwIfAborted();
    try {
      renameSync(temporary, statePath);
      return;
    } catch (error) {
      // Windows can reject replacement while start.ps1 reads the previous state.
      if (error.code !== 'EPERM' || attempt === 5) throw error;
      await delay(25, undefined, { signal });
    }
  }
}

async function saveState() {
  const temporary = statePath + '.' + spec.runId + '.tmp';
  stateWrite = publishState(temporary).catch(async error => {
    await unlink(temporary).catch(() => {});
    throw error;
  });
  await stateWrite;
  aborter.signal.throwIfAborted();
}

async function prepareManagedStart() {
  const { config, binding, identity } = loadLaunchContext(spec);
  log = createLogger({ level: config.logLevel });
  const appPipe = await takeLock(resolve(spec.projectRoot, '.run'));
  if (config.port === binding.port) throw new Error('Proxy and copilot-api cannot share the same port.');
  await Promise.all([canBind(config.host, config.port), canBind(binding.host, binding.port)]);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(signal, () => shutdown(0));
  const manager = await controlRequest(jobPipe, 'ping', token);
  if (!manager.ok || manager.pid !== managerPid || manager.childPid !== process.pid) {
    throw new Error('Unexpected JobHost identity during startup.');
  }
  const healthHost = config.host.includes(':') ? `[${config.host}]` : config.host;
  state = { version: VERSION, status: 'starting', runId: spec.runId, managerPid,
    managerStartTimeUtcTicks: String(manager.startTimeUtcTicks), proxyPid: process.pid,
    launcherPid: spec.launcherPid, copilotPid: null, copilotVersion: null,
    managerPath: spec.managerPath, entryPath: resolve(spec.projectRoot, 'src/index.mjs'),
    configPath: spec.configPath, ...identity, callerCwd: spec.cwd,
    jobPipe, appPipe, controlToken: token, healthUrl: `http://${healthHost}:${config.port}/healthz`, upstream: null };
  await saveState();
  return { config, binding };
}

async function run() {
  const context = mode.managed ? await prepareManagedStart() : null;
  const packageInfo = await resolveLatestPackage({ signal: aborter.signal, cwd: spec.projectRoot, env: process.env, log });
  const env = prependPath(process.env, packageInfo.binDirectory);
  const child = spawn(packageInfo.nodePath, [packageInfo.binPath, ...spec.argv], {
    cwd: spec.cwd, env, stdio: 'inherit', shell: false, windowsHide: false,
  });
  const exitPromise = once(child, 'exit').then(([code]) => code ?? 1);
  if (!context) {
    process.exitCode = await exitPromise;
    return;
  }

  const { config, binding } = context;
  const startupExit = exitPromise.then((code) => {
    throw new Error(`copilot-api exited before startup completed (code ${code}).`);
  });
  const upstream = await Promise.race([waitForUpstream(binding, config), startupExit]);
  const sqliteDbPath = resolveUsageDatabasePath({
    sqliteDbPath: config.sqliteDbPath, apiHome: parseApiHomeOption(spec.argv), cwd: spec.cwd,
  });
  const { createProxyServer } = await import('./server.mjs');
  server = createProxyServer({ config: { ...config, upstream, sqliteDbPath }, log, managedUpstream: true });
  server.listen(config.port, config.host); await once(server, 'listening');
  server.on('error', () => shutdown(1));
  Object.assign(state, { status: 'ready', copilotPid: child.pid, copilotVersion: packageInfo.version, upstream });
  await Promise.race([saveState(), startupExit]);
  log({ event: 'ready', version: VERSION, logLevel: config.logLevel, proxyPort: config.port, upstreamPort: binding.port,
    managerPid, proxyPid: process.pid, copilotVersion: packageInfo.version });
  const code = await exitPromise;
  if (!stopping) { log({ event: 'upstream_exited', code }); await shutdown(code || 1); }
}

run().catch(async (error) => {
  if (stopping) return;
  log({ event: 'startup_error', message: error.message });
  await shutdown(1);
});
