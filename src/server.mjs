import http from 'node:http';
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import { createBodyTransformer } from './body-transformer.mjs';
import { BodyTransformError } from './image-body.mjs';
import { validateConfig } from './config.mjs';
import { headersWithoutHopByHop } from './http-headers.mjs';
import { prepareResponsesBody } from './responses-body.mjs';
import { VERSION } from './version.mjs';
import { createUsageRouter, usageErrorReply } from './usage-routes.mjs';

const transformedRoutes = new Set(['/responses', '/responses/compact', '/v1/responses', '/v1/responses/compact']);

function errorReply(status, code, message, details, headers) {
  return {
    status, error: code,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
    body: JSON.stringify({ error: { code, message, ...details } }),
  };
}

function streamResponse(incoming, headers, res, metrics, signal) {
  function fail(code) {
    // Client cancellation also destroys the upstream. Keep the first cause.
    if (signal.aborted || res.destroyed) return;
    metrics.abortSource = 'upstream';
    metrics.error = code;
    res.destroy();
  }
  incoming.once('error', () => fail('proxy_upstream_stream_error'));
  incoming.once('aborted', () => fail('proxy_upstream_stream_aborted'));
  res.writeHead(incoming.statusCode, headers);
  res.flushHeaders();
  incoming.pipe(res);
}

export function createProxyServer({ config: overrides = {}, log = () => {}, managedUpstream = false, useWorker = true } = {}) {
  const config = validateConfig(overrides, { managedUpstream });
  const prepareUsageRequest = createUsageRouter(config);
  const transformer = createBodyTransformer({ config, useWorker });
  const base = new URL(config.upstream);
  const prefix = base.pathname.replace(/\/$/, '');
  const transport = base.protocol === 'https:' ? https : http;
  const connected = base.protocol === 'https:' ? 'secureConnect' : 'connect';
  const agent = new transport.Agent({ keepAlive: true });

  function forward(req, path, headers, body, signal, metrics) {
    return new Promise((resolve, reject) => {
      const outgoing = transport.request(base, { method: req.method, path: prefix + path, headers, agent, signal });
      metrics.upstreamRequests = 1;
      let timer;
      const clearTimer = () => clearTimeout(timer);
      outgoing.once('socket', socket => {
        if (!socket.connecting) return;
        timer = setTimeout(() => {
          metrics.error = 'proxy_upstream_connect_timeout';
          outgoing.destroy(new Error('Upstream connection timed out'));
        }, config.connectTimeoutMs).unref();
        socket.once(connected, clearTimer);
      });
      outgoing.once('close', clearTimer);
      outgoing.on('error', reject);
      outgoing.once('response', incoming => {
        clearTimer();
        resolve(incoming);
      });
      if (body) outgoing.end(body);
      else {
        req.once('error', () => outgoing.destroy());
        req.pipe(outgoing);
      }
    });
  }

  const server = http.createServer(async (req, res) => {
    const started = performance.now();
    const controller = new AbortController();
    const { signal } = controller;
    const metrics = { requestId: randomUUID(), method: req.method, upstreamRequests: 0 };
    let dashboard;
    let incoming;

    function disconnect() {
      metrics.abortSource ||= 'client';
      controller.abort();
      incoming?.destroy();
    }
    req.once('aborted', disconnect);
    res.once('close', () => {
      if (!res.writableFinished) disconnect();
      try {
        log({ event: 'request', ...metrics, status: res.headersSent ? res.statusCode : null,
          aborted: signal.aborted, durationMs: Math.round(performance.now() - started) });
      } catch { /* Logging must not interrupt requests. */ }
    });

    function send(reply) {
      if (signal.aborted || res.destroyed) return;
      if (reply.error) metrics.error = reply.error;
      res.writeHead(reply.status, reply.headers);
      res.end(reply.body);
    }

    try {
      if (!req.url?.startsWith('/')) {
        res.setHeader('connection', 'close');
        return send(errorReply(400, 'proxy_invalid_target', '请求路径必须使用 origin form。'));
      }
      const route = req.url.split('?')[0];
      dashboard = prepareUsageRequest(req, route);
      const responses = transformedRoutes.has(route);
      metrics.route = dashboard || responses || route === '/healthz' ? route : 'passthrough';
      if (dashboard?.reply) return send(await dashboard.reply);
      if (req.method === 'GET' && route === '/healthz') {
        return send({
          status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
          body: JSON.stringify({ service: 'copilot-image-proxy', status: 'ok', pid: process.pid, version: VERSION }),
        });
      }

      const headers = headersWithoutHopByHop(req.headers);
      delete headers.host;
      if (dashboard) headers['accept-encoding'] = 'identity';
      const body = req.method === 'POST' && responses
        ? await prepareResponsesBody(req, headers, { config, transformer, metrics, signal })
        : null;
      signal.throwIfAborted();
      incoming = await forward(req, dashboard?.upstreamPath ?? req.url, headers, body, signal, metrics);
      if (signal.aborted) return incoming.destroy();
      const responseHeaders = headersWithoutHopByHop(incoming.headers);
      if (dashboard) {
        const reply = await dashboard.readResponse(incoming, responseHeaders, signal);
        if (reply) return send(reply);
      }
      streamResponse(incoming, responseHeaders, res, metrics, signal);
    } catch (error) {
      if (signal.aborted || res.destroyed || res.writableEnded) return;
      if (res.headersSent) {
        metrics.abortSource = 'proxy';
        res.destroy();
        return;
      }
      if (incoming) {
        const reply = usageErrorReply(error, dashboard?.headers);
        metrics.abortSource = reply ? 'proxy' : 'upstream';
        incoming.destroy();
        res.setHeader('connection', 'close');
        send(reply ?? errorReply(502, 'proxy_upstream_stream_error', '无法读取完整上游响应。', undefined, dashboard?.headers));
        controller.abort();
      } else if (metrics.upstreamRequests) {
        send(errorReply(502, metrics.error ?? 'proxy_upstream_unavailable',
          '无法连接或读取原 copilot-api，请检查其运行状态。', undefined, dashboard?.headers));
      } else {
        res.setHeader('connection', 'close');
        send(error instanceof BodyTransformError
          ? errorReply(error.status, error.code, error.message, error.details)
          : errorReply(500, 'proxy_internal_error', '图片代理内部处理失败，请查看元数据日志。'));
      }
    }
  });
  server.requestTimeout = 0;
  server.once('close', () => {
    agent.destroy();
    void transformer.close();
  });
  return server;
}
