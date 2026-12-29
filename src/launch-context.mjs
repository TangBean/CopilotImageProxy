import { createHash } from 'node:crypto';
import path from 'node:path';
import { loadConfigSnapshot } from './config.mjs';
import { classifyCopilotArgs, resolveBinding } from './upstream.mjs';

function contextDigest(binding, cwd, env) {
  const relevant = Object.entries(env).filter(([key]) => /^(?:HOST|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|COPILOT_API_.*|GITHUB_TOKEN|GH_TOKEN|NODE_EXTRA_CA_CERTS|NODE_USE_SYSTEM_CA|NPM_CONFIG_(?:REGISTRY|PROXY|HTTPS_PROXY|USERCONFIG))$/i.test(key))
    .map(([key, value]) => [key.toUpperCase(), value]).sort(([a], [b]) => a.localeCompare(b));
  return createHash('sha256').update(JSON.stringify({ cwd: path.resolve(cwd).toLowerCase(), binding, environment: relevant })).digest('hex');
}

export function loadLaunchContext({ argv, cwd, configPath, explicitConfig }, env = process.env) {
  const { config, configSha256 } = loadConfigSnapshot(configPath, { allowMissing: !explicitConfig, managedStart: true });
  const binding = resolveBinding(argv, env);
  return {
    config, binding,
    identity: {
      configSha256,
      argsDigest: createHash('sha256').update(JSON.stringify(argv)).digest('hex'),
      startupContextDigest: contextDigest(binding, cwd, env),
    },
  };
}

if (import.meta.main ?? (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename)) {
  try {
    const [configPath, encodedArgs] = process.argv.slice(2);
    const argv = JSON.parse(Buffer.from(encodedArgs, 'base64').toString('utf8'));
    if (!classifyCopilotArgs(argv).managed) throw new Error('Use the foreground CLI for auth, help, debug or MCP commands.');
    const { config, identity } = loadLaunchContext({ argv, configPath, explicitConfig: true, cwd: process.cwd() });
    console.log(JSON.stringify({ timeout: config.upstreamStartupTimeoutMs, ...identity }));
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  }
}
