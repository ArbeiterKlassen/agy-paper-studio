import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { createEsmBundler } from '../scripts/esm-bundler.mjs';
import { checkBackendHealth, createProxyServer, injectBridgeScripts } from '../sidecars/paper-studio/sidecar.mjs';

function listen(server) {
  return new Promise((resolveListen) => {
    server.listen(0, '127.0.0.1', () => {
      resolveListen(server.address().port);
    });
  });
}

function close(server) {
  return new Promise((resolveClose) => server.close(() => resolveClose()));
}

test('createEsmBundler transforms multi-file ESM into executable classic IIFE', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ps-bundle-test-'));
  try {
    mkdirSync(join(dir, 'js'), { recursive: true });
    writeFileSync(
      join(dir, 'js', 'math.js'),
      [
        'export const BASE = 40;',
        'export function add(a, b) { return a + b; }',
      ].join('\n')
    );
    writeFileSync(
      join(dir, 'app.js'),
      [
        "import { BASE as offset, add } from './js/math.js';",
        'globalThis.__RESULT = add(offset, 2);',
      ].join('\n')
    );
    const bundler = createEsmBundler(dir);
    const code = bundler.bundle('/app.js');
    const ctx = {};
    vm.runInNewContext(code, ctx);
    assert.equal(ctx.__RESULT, 42);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('injectBridgeScripts rewrites module app.js tag to classic /_agy_app_bundle.js', () => {
  const raw = '<!doctype html><html><head><title>PS</title></head><body><script type="module" src="/app.js"></script></body></html>';
  const out = injectBridgeScripts(raw, true);
  assert.match(out, /<script src="\/preload\.js"><\/script><script src="\/_agy_bridge\.js"><\/script>/);
  assert.match(out, /<script src="\/_agy_app_bundle\.js"><\/script>/);
  assert.doesNotMatch(out, /type=["']module["']/);
});

test('rejects non-loopback Host and external web Origin headers on GET and POST', async () => {
  const proxy = createProxyServer({
    config: { host: '127.0.0.1', port: 19999, panelEntry: '/nonexistent' },
    authToken: 'secret-token-123',
    ensureBackend: async () => ({ ok: true }),
  });
  const port = await listen(proxy);
  try {
    const badHost = await new Promise((resolveReq, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/api/health',
        method: 'GET',
        headers: { host: 'evil.example.com' },
      }, (res) => {
        res.resume();
        resolveReq(res.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(badHost, 403);

    const badGetOrigin = await fetch(`http://127.0.0.1:${port}/app.js`, {
      method: 'GET',
      headers: { origin: 'https://evil.example.com' },
    });
    assert.equal(badGetOrigin.status, 403);

    const badPostOrigin = await fetch(`http://127.0.0.1:${port}/api/action`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://evil.example.com',
      },
      body: '{}',
    });
    assert.equal(badPostOrigin.status, 403);
  } finally {
    await close(proxy);
  }
});

test('serves /healthz, /preload.js, /_agy_bridge.js, allows plugin:// CORS, and gates mutating API calls', async () => {
  let seenOrigin = null;
  let seenUrl = null;
  const mockBackend = http.createServer((req, res) => {
    seenOrigin = req.headers.origin;
    seenUrl = req.url;
    const pathOnly = (req.url || '/').split('?')[0];
    if (pathOnly === '/') {
      const html = '<!doctype html><html><head><title>PS</title></head><body><script type="module" src="/app.js"></script></body></html>';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(html) });
      res.end(html);
      return;
    }
    if (pathOnly === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'POST' && pathOnly === '/api/action') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404).end('not found');
  });
  const mockPort = await listen(mockBackend);
  const proxy = createProxyServer({
    config: { host: '127.0.0.1', port: mockPort, panelEntry: '/nonexistent' },
    authToken: 'secret-token-123',
    ensureBackend: async () => ({ ok: true }),
  });
  const proxyPort = await listen(proxy);

  try {
    const hz = await fetch(`http://127.0.0.1:${proxyPort}/healthz`);
    assert.equal(hz.status, 200);

    const bridge = await fetch(`http://127.0.0.1:${proxyPort}/_agy_bridge.js`, {
      headers: { origin: 'plugin://agy-paper-studio' },
    });
    assert.equal(bridge.status, 200);
    assert.equal(bridge.headers.get('access-control-allow-origin'), 'plugin://agy-paper-studio');
    const bridgeCode = await bridge.text();
    assert.match(bridgeCode, /X-Sidecar-Token/);
    assert.match(bridgeCode, /replaceState/);

    const getApi = await fetch(`http://127.0.0.1:${proxyPort}/api/health?token=secret-token-123`);
    assert.equal(getApi.status, 200);
    assert.equal(seenUrl, '/api/health');

    const unauthPost = await fetch(`http://127.0.0.1:${proxyPort}/api/action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'plugin://agy-paper-studio' },
      body: JSON.stringify({ op: 'ping' }),
    });
    assert.equal(unauthPost.status, 401);

    const authPost = await fetch(`http://127.0.0.1:${proxyPort}/api/action`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'plugin://agy-paper-studio',
        'x-sidecar-token': 'secret-token-123',
      },
      body: JSON.stringify({ op: 'ping' }),
    });
    assert.equal(authPost.status, 200);
    assert.equal(seenOrigin, `http://127.0.0.1:${mockPort}`);
  } finally {
    await close(proxy);
    await close(mockBackend);
  }
});

test('bundles real paper-platform frontend and executes render() in mock DOM VM', async (t) => {
  const pubDir = resolve(process.cwd(), '..', 'paper-platform', 'packages', 'panel', 'public');
  if (!existsSync(join(pubDir, 'app.js'))) {
    t.skip('Sibling paper-platform checkout not present');
    return;
  }
  const bundler = createEsmBundler(pubDir);
  const code = bundler.bundle('/app.js');
  // 1. Must compile with zero syntax errors
  const script = new vm.Script(code, { filename: '_agy_app_bundle.js' });

  // 2. Execute against minimal mock DOM and verify render() replaces placeholder
  const makeEl = (id) => ({
    id,
    innerHTML: id === 'ps-view' ? '<p class="ps-placeholder">正在读取工程…</p>' : '',
    textContent: '',
    hidden: false,
    dataset: {},
    childElementCount: 0,
    children: [],
    classList: { toggle() {}, add() {}, remove() {} },
    setAttribute() {},
    getAttribute() { return ''; },
    addEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest() { return null; },
  });
  const elements = new Map([
    ['ps-nav', makeEl('ps-nav')],
    ['ps-topbar', makeEl('ps-topbar')],
    ['ps-view', makeEl('ps-view')],
    ['ps-menu', makeEl('ps-menu')],
    ['ps-drawer', makeEl('ps-drawer')],
    ['ps-toast', makeEl('ps-toast')],
    ['ps-scrim', makeEl('ps-scrim')],
  ]);
  const storage = new Map();
  const docEl = { dataset: { mode: 'dark' }, style: { setProperty() {} } };
  const mockWindow = {
    location: { hash: '#/overview', origin: 'http://127.0.0.1:7717', search: '', port: '7717', href: 'http://127.0.0.1:7717/#/overview' },
    history: { replaceState(_s, _t, u) { if (typeof u === 'string' && u.startsWith('#')) mockWindow.location.hash = u; }, pushState() {} },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    scrollTo() {},
    requestAnimationFrame: () => 0,
    parent: null,
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, counts: {}, projects: [], events: [], pins: false }),
    }),
  };
  mockWindow.parent = mockWindow;
  mockWindow.window = mockWindow;
  mockWindow.document = {
    documentElement: docEl,
    body: { classList: { toggle() {} } },
    activeElement: null,
    getElementById: (id) => elements.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    createElement: (tag) => makeEl(tag),
  };
  const ctx = vm.createContext({
    ...mockWindow,
    console,
    URL,
    URLSearchParams,
    Headers,
    Request,
    Intl,
    Math,
    Date,
    JSON,
    Object,
    Array,
    Map,
    Set,
    Promise,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    setTimeout: mockWindow.setTimeout,
    clearTimeout: mockWindow.clearTimeout,
    setInterval: mockWindow.setInterval,
  });

  script.runInContext(ctx);
  // Allow initial microtask batch to settle
  await new Promise((r) => setImmediate(r));

  assert.match(elements.get('ps-nav').innerHTML, /Paper Studio/, 'ps-nav should be rendered');
  assert.match(elements.get('ps-topbar').innerHTML, /ps-project-switch|刷新/, 'ps-topbar should be rendered');
  assert.doesNotMatch(elements.get('ps-view').innerHTML, /正在读取工程…/, 'ps-view placeholder should be replaced');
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
