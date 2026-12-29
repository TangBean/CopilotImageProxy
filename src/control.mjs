import net from 'node:net';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile, realpath, unlink } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const pipePath = (name) => name.startsWith('\\\\.\\pipe\\') ? name : `\\\\.\\pipe\\${name}`;

export async function listenForProject(server, runDir) {
  const directory = (await realpath(runDir)).toLowerCase();
  const name = 'cip-app-' + createHash('sha256').update(directory).digest('hex');
  await once(server.listen(pipePath(name)), 'listening');
  return name;
}

export function controlRequest(name, command, token, argument, timeoutMs = 2000) {
  return new Promise((resolveReply, reject) => {
    const socket = net.createConnection(pipePath(name));
    let buffer = ''; let settled = false;
    const finish = (error, value) => {
      if (settled) return; settled = true;
      clearTimeout(timer); socket.destroy();
      if (error) reject(error); else resolveReply(value);
    };
    const timer = setTimeout(() => finish(new Error('Control channel timed out')), timeoutMs);
    socket.once('connect', () => socket.write(`${command} ${token}${argument === undefined ? '' : ` ${argument}`}\n`));
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > 8192) return finish(new Error('Invalid control response'));
      if (!buffer.includes('\n')) return;
      try { finish(null, JSON.parse(buffer.slice(0, buffer.indexOf('\n')))); }
      catch { finish(new Error('Invalid control response')); }
    });
    socket.once('error', () => finish(new Error('Control channel is unavailable')));
    socket.once('end', () => { if (!settled) finish(new Error('Control channel closed without a response')); });
  });
}

export function processAlive(pid) {
  try { return process.kill(pid, 0); }
  catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

function matchesIdentity(state, expected) {
  return state.runId === expected.runId && state.managerPid === expected.managerPid &&
    String(state.managerStartTimeUtcTicks) === expected.ticks;
}

async function verifiedState(statePath, expected) {
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  if (expected && !matchesIdentity(state, expected)) {
    throw new Error('The recorded service changed after process verification.');
  }
  const ping = await controlRequest(state.jobPipe, 'ping', state.controlToken);
  if (!ping.ok || ping.pid !== state.managerPid || String(ping.startTimeUtcTicks) !== String(state.managerStartTimeUtcTicks)) {
    throw new Error('The recorded process identity does not match this service.');
  }
  return state;
}

// After a hard exit the stop script may race a foreground launch. Use the
// manager's own lock across both reading the old identity and removing it.
export async function removeStoppedState(statePath, expected) {
  const lock = net.createServer(socket => socket.destroy());
  try {
    await listenForProject(lock, dirname(statePath));
    const state = JSON.parse(await readFile(statePath, 'utf8'));
    if (matchesIdentity(state, expected) && !processAlive(state.managerPid)) await unlink(statePath);
  } catch (error) {
    if (error.code !== 'EADDRINUSE' && error.code !== 'ENOENT') throw error;
  } finally {
    if (lock.listening) lock.close();
  }
}

async function waitForStop(state, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (processAlive(state.managerPid)) {
    if (Date.now() >= deadline) return false;
    await delay(100);
  }
  return true;
}

export async function stopManagedService(statePath, expected) {
  const state = await verifiedState(statePath, expected);
  const app = await controlRequest(state.appPipe, 'stop', state.controlToken).catch(() => null);
  if (app?.ok && await waitForStop(state, 5000)) return;
  const supervisor = await controlRequest(state.jobPipe, 'stop', state.controlToken);
  if (!supervisor.ok) throw new Error('Supervisor stop request rejected');
  if (!await waitForStop(state, 8000)) throw new Error('The supervisor did not exit after the stop request.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, path, runId, pid, ticks] = process.argv.slice(2);
  const expected = runId === undefined ? undefined : { runId, managerPid: Number(pid), ticks };
  try {
    if (command === 'stop' && path) {
      await stopManagedService(path, expected);
      if (!expected) process.stdout.write('Stopped the managed proxy and copilot-api process group.\n');
    } else if (command === 'cleanup' && path && expected) {
      await removeStoppedState(path, expected);
    } else if (command === 'status' && path) {
      const state = await verifiedState(path, expected);
      process.stdout.write(JSON.stringify({ ok: true, status: state.status, managerPid: state.managerPid, proxyPid: state.proxyPid,
        copilotVersion: state.copilotVersion, healthUrl: state.healthUrl, argsDigest: state.argsDigest,
        startupContextDigest: state.startupContextDigest, configSha256: state.configSha256 }) + '\n');
    } else throw new Error('Usage: node src/control.mjs stop|status service.json');
  } catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
