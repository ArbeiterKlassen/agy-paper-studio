#!/usr/bin/env node
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { resolveConfig } from '../../scripts/config.mjs';
import { createEsmBundler } from '../../scripts/esm-bundler.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);
const COOKIE_NAME = 'agy_paper_studio_token';
const CORS_ALLOW_HEADERS = 'Content-Type, X-Sidecar-Token, X-Antigravity-Sidecar-Token, Authorization';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function getCliArg(prefix) {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith(prefix)) return arg.slice(prefix.length).trim();
  }
  return undefined;
}

export function resolveListenPort(env = process.env) {
  const cli = getCliArg('--port=');
  if (cli !== undefined) {
    const n = Number(cli);
    if (Number.isInteger(n) && n >= 0 && n <= 65535) return n;
  }
  const envPort = Number(env.ANTIGRAVITY_SIDECAR_WEB_PORT || '');
  if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535) return envPort;
  return 0;
}

export function resolveAuthToken(env = process.env) {
  const cli = getCliArg('--token=');
  if (cli !== undefined) return cli;
  return (
    env.ANTIGRAVITY_SIDECAR_UI_TOKEN ??
    env.ANTIGRAVITY_SIDECAR_AUTH_TOKEN ??
    env.ANTIGRAVITY_SIDECAR_WEB_TOKEN ??
    ''
  ).trim();
}

export function isLoopbackHostname(rawHost) {
  if (!rawHost || typeof rawHost !== 'string') return false;
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed) return false;
  try {
    const parsed = new URL(`http://${trimmed}`);
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return LOOPBACK_HOSTS.has(hostname);
  } catch {
    return false;
  }
}

export function isLoopbackOrigin(rawOrigin) {
  if (!rawOrigin || typeof rawOrigin !== 'string') return false;
  const trimmed = rawOrigin.trim();
  if (!trimmed || trimmed === 'null') return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return LOOPBACK_HOSTS.has(hostname);
  } catch {
    return false;
  }
}

export function isSandboxedSidecarOrigin(rawOrigin) {
  if (!rawOrigin || typeof rawOrigin !== 'string') return false;
  const trimmed = rawOrigin.trim().toLowerCase();
  return (
    trimmed === 'null' ||
    trimmed.startsWith('sidecar://') ||
    trimmed.startsWith('plugin://') ||
    trimmed.startsWith('vscode-webview://')
  );
}

function safeTokenEquals(a, b) {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

function extractToken(req) {
  for (const name of ['x-sidecar-token', 'x-antigravity-sidecar-token']) {
    const val = req.headers[name];
    if (typeof val === 'string' && val.trim()) return { token: val.trim(), fromQuery: false };
  }
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    const val = auth.slice(7).trim();
    if (val) return { token: val, fromQuery: false };
  }
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const queryToken = (url.searchParams.get('token') || '').trim();
  if (queryToken) return { token: queryToken, fromQuery: true };
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[COOKIE_NAME]) return { token: cookies[COOKIE_NAME], fromQuery: false };
  return { token: '', fromQuery: false };
}

function checkToken(req, expectedToken) {
  if (!expectedToken) return { ok: true, setCookie: false };
  const { token, fromQuery } = extractToken(req);
  if (token && safeTokenEquals(token, expectedToken)) {
    return { ok: true, setCookie: fromQuery };
  }
  return { ok: false, setCookie: false };
}

let cachedPreloadJs = null;
function loadPreloadJs(env = process.env) {
  if (cachedPreloadJs !== null) return cachedPreloadJs;
  const appDataDir = (env.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  const candidates = [
    appDataDir ? join(appDataDir, 'sidecar_sdk', 'preload.js') : '',
    appDataDir ? join(appDataDir, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js') : '',
    join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) {
        const text = readFileSync(candidate, 'utf8');
        if (text.trim()) {
          cachedPreloadJs = text;
          return cachedPreloadJs;
        }
      }
    } catch {
      // try next candidate
    }
  }
  cachedPreloadJs = '/* sidecar preload fallback */\n';
  return cachedPreloadJs;
}

export function buildBridgeScript(fallbackToken) {
  const tokenJson = JSON.stringify(fallbackToken || '');
  return `(function () {
  var fallbackToken = ${tokenJson};
  function resolveToken() {
    try {
      var injected = window.__ANTIGRAVITY_SIDECAR_CONFIG__;
      if (injected && typeof injected.token === 'string' && injected.token) return injected.token;
    } catch (_) {}
    try {
      var rawSearch = (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__)
        ? window.__ANTIGRAVITY_SIDECAR_SEARCH__
        : (window.location && window.location.search) || '';
      var search = rawSearch && rawSearch.charAt(0) !== '?' ? '?' + rawSearch : rawSearch;
      var q = new URLSearchParams(search).get('token');
      if (q) return q;
    } catch (_) {}
    return fallbackToken || '';
  }

  // Guard history.replaceState / pushState inside sandboxed or opaque iframes.
  try {
    var origReplace = window.history.replaceState.bind(window.history);
    var origPush = window.history.pushState.bind(window.history);
    window.history.replaceState = function (state, title, url) {
      try {
        return origReplace(state, title, url);
      } catch (_) {
        if (typeof url === 'string' && url.charAt(0) === '#') {
          try { window.location.hash = url; } catch (__) {}
        }
      }
    };
    window.history.pushState = function (state, title, url) {
      try {
        return origPush(state, title, url);
      } catch (_) {
        if (typeof url === 'string' && url.charAt(0) === '#') {
          try { window.location.hash = url; } catch (__) {}
        }
      }
    };
  } catch (_) {}

  // Attach X-Sidecar-Token automatically on same-origin /api/* fetch calls.
  if (typeof window.fetch === 'function') {
    var origFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      try {
        var raw = typeof input === 'string'
          ? input
          : (input instanceof URL ? input.href : (input && input.url) || '');
        var u = new URL(raw, window.location.href);
        if (u.origin === window.location.origin && u.pathname.indexOf('/api/') === 0) {
          var token = resolveToken();
          if (token) {
            var nextInit = Object.assign({}, init);
            var headers = new Headers(nextInit.headers || (input instanceof Request ? input.headers : undefined));
            if (!headers.has('X-Sidecar-Token')) headers.set('X-Sidecar-Token', token);
            nextInit.headers = headers;
            return origFetch(input, nextInit);
          }
        }
      } catch (_) {}
      return origFetch(input, init);
    };
  }

  // Diagnostic fallback if an uncaught error prevents the panel from booting.
  var errors = [];
  window.addEventListener('error', function (ev) {
    errors.push(String((ev && ev.message) || (ev && ev.error) || 'Script error'));
  });
  window.addEventListener('unhandledrejection', function (ev) {
    errors.push(String((ev && ev.reason && (ev.reason.message || ev.reason)) || 'Unhandled rejection'));
  });
  window.setTimeout(function () {
    try {
      var topbar = document.getElementById('ps-topbar');
      var view = document.getElementById('ps-view');
      if (topbar && topbar.children.length === 0 && view) {
        var text = view.textContent || '';
        if (text.indexOf('正在读取工程') !== -1 || !text.trim()) {
          var msg = errors.length ? errors.join('\\n') : '前端脚本未能完成初始化（4s 超时）。请检查控制台报错或重载面板。';
          view.innerHTML = '';
          var box = document.createElement('div');
          box.style.cssText = 'margin:16px;padding:14px 16px;border-radius:8px;border:1px solid #b45309;background:rgba(180,83,9,0.12);color:#fde68a;font:13px/1.6 system-ui,sans-serif;white-space:pre-wrap;word-break:break-word;';
          box.textContent = 'Paper Studio 加载诊断：\\n' + msg;
          view.appendChild(box);
        }
      }
    } catch (_) {}
  }, 4000);
})();
`;
}

export function injectBridgeScripts(html, hasPublicBundle = false) {
  const tags = '<script src="/preload.js"></script><script src="/_agy_bridge.js"></script>';
  let out = /<head[^>]*>/i.test(html)
    ? html.replace(/<head[^>]*>/i, (m) => `${m}${tags}`)
    : `${tags}${html}`;
  if (hasPublicBundle) {
    out = out.replace(
      /<script\s+type=["']module["']\s+src=["']\/app\.js["']\s*><\/script>/i,
      '<script src="/_agy_app_bundle.js"></script>'
    );
  }
  return out;
}

export async function checkBackendHealth(host, port, timeoutMs = 2000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://${host}:${port}/api/health`, {
      signal: controller.signal,
      headers: { host: `${host}:${port}` },
    });
    if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
    const h = await res.json();
    const valid =
      h?.ok === true &&
      h?.app === 'paper-studio' &&
      h?.panelProtocol === 2 &&
      Number(h?.port) === Number(port) &&
      Number.isSafeInteger(h?.pid) &&
      h.pid > 0;
    if (!valid) {
      return { ok: false, conflict: true, reason: `Port ${port} is occupied by an unexpected service` };
    }
    return { ok: true, health: h };
  } catch (err) {
    return { ok: false, reason: err?.message || String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export function createBackendEnsurer(config) {
  let starting = null;
  let lastHealthyAt = 0;

  return async function ensureBackend() {
    if (Date.now() - lastHealthyAt < 3000) {
      return { ok: true, cached: true };
    }
    if (!starting) {
      starting = (async () => {
        const probe = await checkBackendHealth(config.host, config.port);
        if (probe.ok) {
          lastHealthyAt = Date.now();
          return { ok: true, reused: true, health: probe.health };
        }
        if (probe.conflict) {
          throw new Error(probe.reason);
        }
        if (!existsSync(config.panelEntry)) {
          throw new Error(
            `Paper Studio backend entry not found: ${config.panelEntry}. ` +
            `Re-run install.ps1 -PaperPlatformRoot <path> or set PAPER_PLATFORM_ROOT.`
          );
        }
        const child = spawn(
          process.execPath,
          [config.panelEntry, '--port', String(config.port), '--host', config.host],
          {
            cwd: dirname(config.panelEntry),
            windowsHide: true,
            detached: true,
            stdio: 'ignore',
          }
        );
        let spawnFailed = null;
        child.on('error', (err) => {
          spawnFailed = err;
        });
        child.unref();

        for (let i = 0; i < 45; i += 1) {
          if (spawnFailed) throw spawnFailed;
          await sleep(200);
          const check = await checkBackendHealth(config.host, config.port, 1500);
          if (check.ok) {
            lastHealthyAt = Date.now();
            return { ok: true, spawned: true, health: check.health };
          }
          if (check.conflict) throw new Error(check.reason);
        }
        throw new Error(`Timed out waiting for Paper Studio backend at http://${config.host}:${config.port}`);
      })().finally(() => {
        starting = null;
      });
    }
    return starting;
  };
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));
}

function sendDiagnosticHtml(res, status, message, config) {
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Paper Studio — Offline</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 24px; background: #161822; color: #e6e8f2; }
    .card { max-width: 560px; margin: 40px auto; background: #1e2130; border: 1px solid #303652; border-radius: 12px; padding: 20px 24px; }
    h1 { margin: 0 0 12px; font-size: 18px; color: #c7d2fe; }
    p, li { font-size: 13px; line-height: 1.6; color: #c2c7da; }
    code { background: #12141d; padding: 2px 6px; border-radius: 4px; color: #a5b4fc; word-break: break-all; }
    button { margin-top: 12px; padding: 7px 14px; border: 0; border-radius: 6px; background: #4859a7; color: #fff; cursor: pointer; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Paper Studio 后台暂不可用</h1>
    <p>${escapeHtml(message)}</p>
    <ul>
      <li>目标地址：<code>http://${escapeHtml(config.host)}:${escapeHtml(config.port)}</code></li>
      <li>后台入口：<code>${escapeHtml(config.panelEntry)}</code></li>
    </ul>
    <button onclick="location.reload()">重试连接</button>
  </div>
</body>
</html>`;
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(html);
}

function buildUpstreamHeaders(reqHeaders, upstreamHost, upstreamOrigin, rewriteOrigin, forceIdentity) {
  const out = {};
  for (const [k, v] of Object.entries(reqHeaders)) {
    const lk = k.toLowerCase();
    if (HOP_BY_HOP.has(lk) || lk === 'host' || lk === 'origin') continue;
    if (forceIdentity && lk === 'accept-encoding') continue;
    if (v !== undefined) out[k] = v;
  }
  out.host = upstreamHost;
  if (rewriteOrigin) {
    out.origin = upstreamOrigin;
  }
  if (forceIdentity) {
    out['accept-encoding'] = 'identity';
  }
  return out;
}

export function createProxyServer(options = {}) {
  const config = options.config || resolveConfig();
  const authToken = options.authToken ?? resolveAuthToken();
  const ensureBackend = options.ensureBackend || createBackendEnsurer(config);
  const publicDir = config.panelEntry ? join(dirname(config.panelEntry), 'public') : '';
  const hasPublicBundle = Boolean(publicDir && existsSync(join(publicDir, 'app.js')));
  const bundler = options.bundler || (hasPublicBundle ? createEsmBundler(publicDir) : null);
  const upstreamHost = `${config.host}:${config.port}`;
  const upstreamOrigin = `http://${upstreamHost}`;

  return http.createServer(async (req, res) => {
    const hostHeader = req.headers.host;
    if (!isLoopbackHostname(hostHeader)) {
      sendJson(res, 403, { ok: false, code: 'BAD_HOST', message: 'Loopback Host header required.' });
      return;
    }

    const originHeader = req.headers.origin;
    const hasOrigin = originHeader !== undefined && String(originHeader).trim() !== '';
    const loopbackOrigin = hasOrigin && isLoopbackOrigin(originHeader);
    const sandboxedOrigin = hasOrigin && isSandboxedSidecarOrigin(originHeader);

    if (hasOrigin && !loopbackOrigin && !sandboxedOrigin) {
      sendJson(res, 403, { ok: false, code: 'BAD_ORIGIN', message: 'Only loopback origins are allowed.' });
      return;
    }

    if (hasOrigin) {
      res.setHeader('access-control-allow-origin', String(originHeader).trim());
      res.setHeader('vary', 'Origin');
      res.setHeader('access-control-allow-methods', 'GET, HEAD, POST, OPTIONS');
      res.setHeader('access-control-allow-headers', CORS_ALLOW_HEADERS);
    }

    const method = String(req.method || 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const reqUrl = req.url || '/';
    const targetUrl = new URL(reqUrl, upstreamOrigin);
    if (targetUrl.origin !== upstreamOrigin) {
      sendJson(res, 400, { ok: false, code: 'BAD_URL', message: 'Invalid request path.' });
      return;
    }
    const pathOnly = targetUrl.pathname;

    if (method === 'GET' && pathOnly === '/healthz') {
      sendJson(res, 200, { ok: true });
      return;
    }

    if ((method === 'GET' || method === 'HEAD') && pathOnly === '/preload.js') {
      const body = Buffer.from(loadPreloadJs(), 'utf8');
      res.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'content-length': String(body.byteLength),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(method === 'HEAD' ? undefined : body);
      return;
    }

    if ((method === 'GET' || method === 'HEAD') && pathOnly === '/_agy_bridge.js') {
      const body = Buffer.from(buildBridgeScript(authToken), 'utf8');
      res.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'content-length': String(body.byteLength),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(method === 'HEAD' ? undefined : body);
      return;
    }

    if ((method === 'GET' || method === 'HEAD') && pathOnly === '/_agy_app_bundle.js' && bundler) {
      try {
        const bundled = bundler.bundle('/app.js');
        const body = Buffer.from(bundled, 'utf8');
        res.writeHead(200, {
          'content-type': 'text/javascript; charset=utf-8',
          'content-length': String(body.byteLength),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        res.end(method === 'HEAD' ? undefined : body);
      } catch (err) {
        sendJson(res, 500, { ok: false, code: 'BUNDLE_ERROR', message: err?.message || String(err) });
      }
      return;
    }

    const isApi = pathOnly.startsWith('/api/');
    const isMutating = !SAFE_METHODS.has(method);
    const auth = isMutating ? checkToken(req, authToken) : { ok: true, setCookie: false };
    if (!auth.ok) {
      sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', message: 'Missing or invalid sidecar token.' });
      return;
    }

    // Never let an unverified sandboxed/null Origin hit mutating endpoints without a token.
    if (isMutating && sandboxedOrigin && !authToken) {
      sendJson(res, 403, { ok: false, code: 'BAD_ORIGIN', message: 'Only loopback origins are allowed.' });
      return;
    }

    try {
      await ensureBackend();
    } catch (err) {
      const msg = err?.message || String(err);
      if (method === 'GET' && !isApi) {
        sendDiagnosticHtml(res, 503, msg, config);
      } else {
        sendJson(res, 503, { ok: false, code: 'BACKEND_UNAVAILABLE', message: msg });
      }
      return;
    }

    // Never leak the sidecar auth token upstream.
    targetUrl.searchParams.delete('token');
    const upstreamPath = `${targetUrl.pathname}${targetUrl.search}`;

    const mightInjectHtml = Boolean(method === 'GET' && !isApi);
    const proxyReq = http.request(
      {
        protocol: 'http:',
        hostname: config.host,
        port: config.port,
        method,
        path: upstreamPath,
        headers: buildUpstreamHeaders(
          req.headers,
          upstreamHost,
          upstreamOrigin,
          loopbackOrigin || sandboxedOrigin,
          mightInjectHtml
        ),
      },
      (proxyRes) => {
        const resHeaders = {};
        for (const [k, v] of Object.entries(proxyRes.headers)) {
          if (HOP_BY_HOP.has(k.toLowerCase())) continue;
          if (v !== undefined) resHeaders[k] = v;
        }
        if (auth.setCookie && authToken) {
          const cookie = `${COOKIE_NAME}=${encodeURIComponent(authToken)}; HttpOnly; SameSite=Lax; Path=/`;
          const prev = resHeaders['set-cookie'];
          resHeaders['set-cookie'] = Array.isArray(prev) ? [...prev, cookie] : prev ? [prev, cookie] : [cookie];
        }

        const ct = String(proxyRes.headers['content-type'] || '').toLowerCase();
        const encoding = String(proxyRes.headers['content-encoding'] || '').toLowerCase();
        const shouldInject =
          mightInjectHtml &&
          proxyRes.statusCode === 200 &&
          ct.includes('text/html') &&
          (!encoding || encoding === 'identity');

        if (!shouldInject) {
          res.writeHead(proxyRes.statusCode || 502, resHeaders);
          proxyRes.pipe(res);
          return;
        }

        const chunks = [];
        proxyRes.on('data', (chunk) => chunks.push(chunk));
        proxyRes.on('end', () => {
          const html = Buffer.concat(chunks).toString('utf8');
          const injected = injectBridgeScripts(html, Boolean(bundler));
          const bodyBuf = Buffer.from(injected, 'utf8');
          delete resHeaders['content-length'];
          delete resHeaders['Content-Length'];
          resHeaders['content-length'] = String(bodyBuf.byteLength);
          resHeaders['cache-control'] = 'no-store';
          res.writeHead(proxyRes.statusCode || 200, resHeaders);
          res.end(bodyBuf);
        });
        proxyRes.on('error', (err) => {
          if (!res.headersSent) {
            sendDiagnosticHtml(res, 502, err.message, config);
          } else {
            res.destroy(err);
          }
        });
      }
    );

    proxyReq.on('error', (err) => {
      if (!res.headersSent) {
        if (method === 'GET' && !isApi) {
          sendDiagnosticHtml(res, 502, err.message, config);
        } else {
          sendJson(res, 502, { ok: false, code: 'UPSTREAM_ERROR', message: err.message });
        }
      } else {
        res.destroy(err);
      }
    });

    req.on('aborted', () => {
      proxyReq.destroy();
    });

    req.pipe(proxyReq);
  });
}

async function main() {
  const config = resolveConfig();
  const listenPort = resolveListenPort();
  const server = createProxyServer({ config });

  server.keepAliveTimeout = 5000;
  server.headersTimeout = 15000;
  server.on('error', (err) => {
    console.error('[agy-paper-studio-sidecar] server error:', err);
    process.exit(1);
  });

  server.listen(listenPort, '127.0.0.1', () => {
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : listenPort;
    console.log(
      `[agy-paper-studio-sidecar] listening on http://127.0.0.1:${actualPort} -> http://${config.host}:${config.port}`
    );
  });

  // Never stop the shared Paper Studio backend when this sidecar exits:
  // Codex and DeepSeek Harness may still be using the same process.
  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  await main();
}
