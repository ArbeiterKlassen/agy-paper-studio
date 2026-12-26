import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { checkBackendHealth, createProxyServer } from '../sidecars/paper-studio/sidecar.mjs';

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(addr.port);
    });
  });
}

function close(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

test('rejects non-loopback Host and Origin headers', async () => {
  const proxy = createProxyServer({
    config: { host: '127.0.0.1', port: 19999, panelEntry: '/nonexistent' },
    authToken: '',
    ensureBackend: async () => ({ ok: true }),
  });
  const port = await listen(proxy);
  try {
    const badHost = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/api/health',
        method: 'GET',
        headers: { host: 'evil.example.com' },
      }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(badHost, 403);

    const badOrigin = await fetch(`http://127.0.0.1:${port}/api/action`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://evil.example.com',
      },
      body: '{}',
    });
    assert.equal(badOrigin.status, 403);
  } finally {
    await close(proxy);
  }
});

test('proxies GET and POST while rewriting loopback Origin for upstream', async () => {
  let seenOrigin = null;
  let seenHost = null;
  let seenBody = '';
  const mockBackend = http.createServer((req, res) => {
    seenOrigin = req.headers.origin;
    seenHost = req.headers.host;
    if (req.url === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, app: 'paper-studio', panelProtocol: 2, pid: 12345, port: mockPort }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/action') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        seenBody = Buffer.concat(chunks).toString('utf8');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, echoed: JSON.parse(seenBody) }));
      });
      return;
    }
    res.writeHead(404).end('not found');
  });
  const mockPort = await listen(mockBackend);

  const proxy = createProxyServer({
    config: { host: '127.0.0.1', port: mockPort, panelEntry: '/nonexistent' },
    authToken: '',
    ensureBackend: async () => ({ ok: true }),
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/api/action`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: `http://127.0.0.1:${proxyPort}`,
      },
      body: JSON.stringify({ op: 'ping' }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.deepEqual(json.echoed, { op: 'ping' });
    assert.equal(seenHost, `127.0.0.1:${mockPort}`);
    assert.equal(seenOrigin, `http://127.0.0.1:${mockPort}`);
  } finally {
    await close(proxy);
    await close(mockBackend);
  }
});

test('enforces optional sidecar auth token and accepts query token cookie exchange', async () => {
  const mockBackend = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html>ok</html>');
  });
  const mockPort = await listen(mockBackend);
  const proxy = createProxyServer({
    config: { host: '127.0.0.1', port: mockPort, panelEntry: '/nonexistent' },
    authToken: 'secret-token-123',
    ensureBackend: async () => ({ ok: true }),
  });
  const proxyPort = await listen(proxy);

  try {
    const unauth = await fetch(`http://127.0.0.1:${proxyPort}/`);
    assert.equal(unauth.status, 401);

    const withQuery = await fetch(`http://127.0.0.1:${proxyPort}/?token=secret-token-123`);
    assert.equal(withQuery.status, 200);
    const setCookie = withQuery.headers.get('set-cookie') || '';
    assert.match(setCookie, /agy_paper_studio_token=secret-token-123/);

    const cookiePair = setCookie.split(';')[0];
    const withCookie = await fetch(`http://127.0.0.1:${proxyPort}/`, {
      headers: { cookie: cookiePair },
    });
    assert.equal(withCookie.status, 200);
  } finally {
    await close(proxy);
    await close(mockBackend);
  }
});

test('reuses live 127.0.0.1:7717 Paper Studio process without spawning a second one', async (t) => {
  const probe = await checkBackendHealth('127.0.0.1', 7717, 1500);
  if (!probe.ok) {
    t.skip('No live Paper Studio backend running on 127.0.0.1:7717');
    return;
  }
  const initialPid = probe.health.pid;
  const proxy = createProxyServer({
    config: { host: '127.0.0.1', port: 7717, panelEntry: '/nonexistent' },
    authToken: '',
  });
  const proxyPort = await listen(proxy);
  try {
    const healthRes = await fetch(`http://127.0.0.1:${proxyPort}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.pid, initialPid);

    const pageRes = await fetch(`http://127.0.0.1:${proxyPort}/`);
    assert.equal(pageRes.status, 200);
    const html = await pageRes.text();
    assert.match(html, /<!doctype html>|<html/i);
  } finally {
    await close(proxy);
  }
});
